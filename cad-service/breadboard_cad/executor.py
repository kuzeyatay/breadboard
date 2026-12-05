"""Process supervision for one CAD execution.

The service process never runs generated code. It writes a job file into a fresh
directory, starts ``python -m breadboard_cad.worker`` there, waits with a hard
deadline, and reads back a result file. On timeout the whole process tree is
killed — OpenCascade spawns nothing today, but a program that found a way to
would otherwise outlive its supervisor.

Everything that leaves this module is typed. No caller ever parses a terminal
string to find out what happened.
"""

from __future__ import annotations

import base64
import codecs
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

from typing import Any, BinaryIO

from .guard import check_source
from .models import (
    BuildRequest,
    BuildResult,
    ConvertRequest,
    ExecutionFailure,
    ExportedFile,
)
from .worker import IMPORT_FILENAME

#: Captured child output is for debugging, never for control flow.
MAX_CAPTURED_OUTPUT = 16_000
#: A result file larger than this is a malfunction, not a model.
MAX_RESULT_BYTES = 8 * 1024 * 1024
#: One export may not exceed this. A 3D-printable part is far smaller.
MAX_EXPORT_BYTES = 96 * 1024 * 1024
#: An imported exchange file may not exceed this. Larger boundary-representation
#: assemblies tessellate into meshes no browser would draw anyway.
MAX_IMPORT_BYTES = 32 * 1024 * 1024
#: Upper bound on draining buffered logs after the worker exits.
OUTPUT_DRAIN_TIMEOUT_SECONDS = 2.0
_KERNEL_THREAD_LIMITS = {"OMP_NUM_THREADS": "1", "MKL_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1"}


class ExecutionError(Exception):
    def __init__(self, failure: ExecutionFailure) -> None:
        super().__init__(failure.message)
        self.failure = failure


def _child_environment(workdir: str) -> dict[str, str]:
    """A minimal environment: enough to start an interpreter, nothing else.

    The service may be started by the desktop supervisor with API keys, session
    tokens and database paths in its environment. None of that is any use to a
    part description, so none of it is inherited.

    The child's home directory is a throwaway inside its own workspace. Parts of
    CadQuery's import chain insist on resolving one (and fail the import
    outright when they cannot), so the choice is between handing the child the
    real user profile and giving it an empty one that dies with the execution.
    """
    keep = ("SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "LANG", "LC_ALL")
    environment: dict[str, str] = {}
    for name in keep:
        value = os.environ.get(name)
        if value:
            environment[name] = value

    home = os.path.join(workdir, "home")
    os.makedirs(home, exist_ok=True)
    environment["HOME"] = home
    environment["USERPROFILE"] = home
    environment["APPDATA"] = home
    environment["LOCALAPPDATA"] = home
    environment["XDG_CACHE_HOME"] = home
    environment["XDG_CONFIG_HOME"] = home
    environment["MPLCONFIGDIR"] = home
    environment["TEMP"] = workdir
    environment["TMP"] = workdir
    environment["TMPDIR"] = workdir
    if sys.platform == "win32":
        drive, tail = os.path.splitdrive(home)
        environment["HOMEDRIVE"] = drive or "C:"
        environment["HOMEPATH"] = tail or "\\"

    environment["PATH"] = os.path.dirname(sys.executable)
    environment["PYTHONPATH"] = _package_root()
    environment["PYTHONNOUSERSITE"] = "1"
    environment["PYTHONDONTWRITEBYTECODE"] = "1"
    environment["PYTHONUNBUFFERED"] = "1"
    environment["PYTHONHASHSEED"] = "0"
    # Keep OCCT and any BLAS underneath it single-threaded: a build is one
    # part, and unbounded thread pools make the timeout meaningless.
    environment.update(_KERNEL_THREAD_LIMITS)
    return environment


def _package_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _kill_tree(process: subprocess.Popen[bytes]) -> None:
    """Terminate the child and everything it started."""
    if process.poll() is not None:
        return
    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                timeout=10,
                check=False,
            )
        except Exception:
            pass
        if process.poll() is None:
            try:
                process.kill()
            except Exception:
                pass
    else:
        import signal

        try:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        except Exception:
            try:
                process.kill()
            except Exception:
                pass
    try:
        process.wait(timeout=5)
    except Exception:
        pass


class _WorkerOutput:
    """Drain a worker pipe while retaining only the displayed prefix."""

    def __init__(self, stream: BinaryIO) -> None:
        self.stream = stream
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.prefix = ""
        self.characters = 0
        if sys.platform != "win32":
            os.set_blocking(stream.fileno(), False)

    def _append(self, text: str) -> None:
        self.characters += len(text)
        remaining = MAX_CAPTURED_OUTPUT - len(self.prefix)
        if remaining:
            self.prefix += text[:remaining]

    def read_available(self) -> bool:
        if self.stream.closed:
            return False
        fd = self.stream.fileno()
        limit = 64 * 1024
        if sys.platform == "win32":
            # Windows Python 3.10/3.11 cannot set anonymous pipes nonblocking.
            # Peek before reading so neither output stream can block the other.
            import _winapi
            import msvcrt

            try:
                available, _ = _winapi.PeekNamedPipe(msvcrt.get_osfhandle(fd))
            except OSError as error:
                if error.winerror not in (109, 232, 233):  # pipe closed
                    raise
                self.stream.close()
                return False
            if not available:
                return False
            limit = min(limit, available)
        try:
            block = os.read(fd, limit)
        except BlockingIOError:
            return False
        if not block:
            self.stream.close()
            return False
        self._append(self.decoder.decode(block))
        return True

    def finish(self) -> str:
        self._append(self.decoder.decode(b"", final=True))
        omitted = self.characters - len(self.prefix)
        return self.prefix + (f"\n… ({omitted} more characters)" if omitted else "")


def _wait_for_worker(process: subprocess.Popen[bytes], timeout_ms: int) -> tuple[str, str, bool]:
    assert process.stdout is not None and process.stderr is not None
    with process.stdout, process.stderr:
        try:
            stdout = _WorkerOutput(process.stdout)
            stderr = _WorkerOutput(process.stderr)
            deadline = time.monotonic() + timeout_ms / 1000
            timed_out = False
            while process.poll() is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    # The Windows venv launcher owns a separate interpreter.
                    # Kill the tree while the launcher can still identify it.
                    timed_out = True
                    _kill_tree(process)
                    break
                read_stdout = stdout.read_available()
                read_stderr = stderr.read_available()
                if not (read_stdout or read_stderr):
                    try:
                        process.wait(timeout=min(remaining, 0.01))
                    except subprocess.TimeoutExpired:
                        pass
            # Keep bytes already written at exit. An inherited pipe handle
            # must never leave the service waiting for an unrelated process.
            drain_deadline = time.monotonic() + OUTPUT_DRAIN_TIMEOUT_SECONDS
            while time.monotonic() < drain_deadline:
                read_stdout = stdout.read_available()
                read_stderr = stderr.read_available()
                if not (read_stdout or read_stderr):
                    break
            return stdout.finish(), stderr.finish(), timed_out
        except BaseException:
            _kill_tree(process)
            raise


def run_kernel_diagnostic(script: str, timeout_seconds: int) -> subprocess.CompletedProcess[bytes]:
    """Run the service's fixed version probe with bounded output and tree cleanup."""
    argv = [sys.executable, "-s", "-B", "-c", script]
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        process = subprocess.Popen(  # noqa: S603 - fixed service probe, no shell
            argv, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
            env={**os.environ, **_KERNEL_THREAD_LIMITS}, start_new_session=sys.platform != "win32",
        )
        try:
            code = process.wait(timeout=timeout_seconds)
        except BaseException:
            # The Windows venv launcher may own a second Python process.
            _kill_tree(process)
            raise
        stdout.seek(0)
        stderr.seek(0)
        return subprocess.CompletedProcess(argv, code, stdout.read(64 * 1024), stderr.read(4096))


def _safe_output_path(workdir: str, filename: str) -> str:
    """Resolve a produced filename inside the workdir, or refuse it.

    Filenames come from the request, which came from Breadboard, which derives
    them from a fixed format list — but the check is unconditional anyway. A
    filename is never trusted because of where it was supposed to come from.
    """
    if not filename or filename != os.path.basename(filename):
        raise ExecutionError(
            ExecutionFailure(code="invalid_export_path", message="An export filename is not a bare name.")
        )
    if "\x00" in filename or filename in {".", ".."}:
        raise ExecutionError(
            ExecutionFailure(code="invalid_export_path", message="An export filename is not usable.")
        )
    root = os.path.realpath(workdir)
    target = os.path.realpath(os.path.join(root, filename))
    if os.path.commonpath([root, target]) != root:
        raise ExecutionError(
            ExecutionFailure(
                code="export_escaped_workspace",
                message="An export resolved outside its execution workspace.",
            )
        )
    return target


class ExecutionOutcome:
    """A completed execution plus the bytes it produced."""

    def __init__(self, result: BuildResult, files: dict[str, bytes]) -> None:
        self.result = result
        self.files = files


def execute(request: BuildRequest, workspace_root: str | None = None) -> ExecutionOutcome:
    """Run one CAD program under supervision and return its typed result."""

    admission = check_source(request.source, request.entrypoint)
    if not admission.ok:
        return ExecutionOutcome(
            BuildResult(
                ok=False,
                failure=ExecutionFailure(
                    code="forbidden_source",
                    message="The CAD source was refused before execution.",
                    violations=[violation.as_dict() for violation in admission.violations],
                ),
            ),
            {},
        )

    return _supervise(
        request.model_dump(by_alias=True, mode="json"),
        request.timeout_ms,
        workspace_root,
    )


def convert(request: ConvertRequest, workspace_root: str | None = None) -> ExecutionOutcome:
    """Read one CAD exchange file under supervision and mesh it.

    There is no program here and so no admission control — the untrusted input
    is the file. It is written into the same throwaway workspace a generated
    program would run in, under a name this module chooses, and read by the same
    short-lived worker, so a file that crashes OpenCascade costs one request.
    """
    try:
        payload = base64.b64decode(request.content_base64, validate=True)
    except Exception:
        return ExecutionOutcome(
            BuildResult(
                ok=False,
                failure=ExecutionFailure(
                    code="invalid_import_payload",
                    message="The file to import was not valid base64.",
                ),
            ),
            {},
        )
    if not payload:
        return ExecutionOutcome(
            BuildResult(
                ok=False,
                failure=ExecutionFailure(
                    code="invalid_import_payload", message="The file to import is empty."
                ),
            ),
            {},
        )
    if len(payload) > MAX_IMPORT_BYTES:
        return ExecutionOutcome(
            BuildResult(
                ok=False,
                failure=ExecutionFailure(
                    code="import_too_large",
                    message=f"The file to import is {len(payload)} bytes, above the "
                    f"{MAX_IMPORT_BYTES} byte limit.",
                ),
            ),
            {},
        )

    return _supervise(
        {"kind": "convert", "request": request.model_dump(by_alias=True, mode="json")},
        request.timeout_ms,
        workspace_root,
        input_file=(IMPORT_FILENAME, payload),
    )


def _supervise(
    job_payload: dict[str, Any],
    timeout_ms: int,
    workspace_root: str | None,
    input_file: tuple[str, bytes] | None = None,
) -> ExecutionOutcome:
    """Run one worker in a throwaway workspace and read back its result."""

    root = workspace_root or os.path.join(tempfile.gettempdir(), "breadboard-cad")
    os.makedirs(root, exist_ok=True)
    workdir = os.path.join(root, f"exec-{uuid.uuid4().hex}")
    os.makedirs(workdir, exist_ok=False)

    job_path = os.path.join(workdir, "job.json")
    result_path = os.path.join(workdir, "result.json")
    started = time.monotonic()

    try:
        if input_file is not None:
            name, content = input_file
            with open(_safe_output_path(workdir, name), "wb") as binary:
                binary.write(content)

        with open(job_path, "w", encoding="utf-8") as handle:
            json.dump(job_payload, handle)

        popen_extra: dict[str, object] = {}
        if sys.platform == "win32":
            popen_extra["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        else:
            popen_extra["start_new_session"] = True

        # `-s` keeps the user site-packages out, `-B` writes no bytecode into the
        # workspace. `-I` is deliberately not used: it implies `-E`, which would
        # discard the PYTHONPATH that makes this package importable.
        process = subprocess.Popen(  # noqa: S603 - fixed argv, no shell
            [sys.executable, "-s", "-B", "-m", "breadboard_cad.worker", job_path, result_path],
            cwd=workdir,
            env=_child_environment(workdir),
            stdin=subprocess.DEVNULL,
            bufsize=0,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **popen_extra,  # type: ignore[arg-type]
        )

        stdout, stderr, timed_out = _wait_for_worker(process, timeout_ms)

        duration_ms = int((time.monotonic() - started) * 1000)

        if timed_out:
            return ExecutionOutcome(
                BuildResult(
                    ok=False,
                    failure=ExecutionFailure(
                        code="execution_timeout",
                        message=f"The model did not finish within {timeout_ms} ms and its "
                        "process tree was terminated.",
                    ),
                    stdout=stdout,
                    stderr=stderr,
                    durationMs=duration_ms,
                ),
                {},
            )

        if process.returncode != 0:
            result_state = (
                "after writing a result"
                if os.path.isfile(result_path)
                else "without writing a result"
            )
            return ExecutionOutcome(
                BuildResult(
                    ok=False,
                    failure=ExecutionFailure(
                        code="worker_crashed",
                        message=f"The CAD worker exited with code {process.returncode} "
                        f"{result_state}. This is usually an OpenCascade crash.",
                    ),
                    stdout=stdout,
                    stderr=stderr,
                    durationMs=duration_ms,
                ),
                {},
            )

        if not os.path.isfile(result_path):
            return ExecutionOutcome(
                BuildResult(
                    ok=False,
                    failure=ExecutionFailure(
                        code="worker_crashed",
                        message="The CAD worker exited successfully without writing a result.",
                    ),
                    stdout=stdout,
                    stderr=stderr,
                    durationMs=duration_ms,
                ),
                {},
            )

        if os.path.getsize(result_path) > MAX_RESULT_BYTES:
            return ExecutionOutcome(
                BuildResult(
                    ok=False,
                    failure=ExecutionFailure(
                        code="result_too_large",
                        message="The CAD worker produced an oversized result document.",
                    ),
                    durationMs=duration_ms,
                ),
                {},
            )

        with open(result_path, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
        result = BuildResult.model_validate(payload)
        result = result.model_copy(
            update={
                "stdout": stdout,
                "stderr": stderr,
                "duration_ms": result.duration_ms or duration_ms,
            }
        )

        files: dict[str, bytes] = {}
        if result.ok:
            verified: list[ExportedFile] = []
            for export in result.exports:
                path = _safe_output_path(workdir, export.filename)
                if not os.path.isfile(path):
                    raise ExecutionError(
                        ExecutionFailure(
                            code="export_missing",
                            message=f"The {export.format.upper()} export is missing from the "
                            "execution workspace.",
                        )
                    )
                size = os.path.getsize(path)
                if size > MAX_EXPORT_BYTES:
                    raise ExecutionError(
                        ExecutionFailure(
                            code="export_too_large",
                            message=f"The {export.format.upper()} export is {size} bytes, above "
                            f"the {MAX_EXPORT_BYTES} byte limit.",
                        )
                    )
                with open(path, "rb") as handle:
                    payload_bytes = handle.read()
                digest = hashlib.sha256(payload_bytes).hexdigest()
                if digest != export.sha256 or len(payload_bytes) != export.byte_size:
                    raise ExecutionError(
                        ExecutionFailure(
                            code="export_hash_mismatch",
                            message=f"The {export.format.upper()} export changed after it was "
                            "written.",
                        )
                    )
                files[export.format] = payload_bytes
                verified.append(export)
            result = result.model_copy(update={"exports": verified})

        return ExecutionOutcome(result, files)
    except ExecutionError as error:
        return ExecutionOutcome(BuildResult(ok=False, failure=error.failure), {})
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
