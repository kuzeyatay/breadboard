from __future__ import annotations

"""Gemini through the official Antigravity CLI (``agy``), run headless.

This replaces the CLIProxyAPI Antigravity sign-in. That route lifted the
Antigravity OAuth token into the proxy and called Google's model endpoint
directly. The Antigravity terms forbid both: using the service's credentials
"directly within third-party software ... outside the official Antigravity
runtime" (6a) and repurposing the harness "to act as a raw model proxy ... for
an external agent loop or inference backend" (6b). Google suspended the account
that did it (2026-11-15).

What the terms do permit is "running the unmodified Antigravity harness through
its supported interfaces", for example "wrapping it with a third-party user
interface" or "using the Antigravity CLI in headless mode". So this module:

- runs the person's installed ``agy`` unmodified, signed in with its own login
  (the OS keyring); Breadboard never sees or stores an Antigravity token;
- hands it the conversation as one task (``agy -p`` with stream-json input) and
  relays the agent's answer;
- never offers it Breadboard's tools and never turns its answer into tool
  calls. Antigravity runs its own agent loop with its own tools; Breadboard's
  agent loop does not run on top of it. A request with ``tools`` is answered as
  plain text, which is what a wrapping UI receives.

The ids stay ``cliproxy/gemini-*`` (dispatch routes them here the way it routes
``cliproxy/claude-*`` to the official Claude Code CLI), so every surface that
already names a Gemini model keeps working.

Facts from antigravity.google/docs/cli (read 2026-12-06): ``agy -p`` prints one
answer; ``--input-format stream-json`` takes ``{"event":"user","message":
{"content":...}}`` lines on stdin; ``--output-format stream-json`` emits
``init``, ``step_update`` (``agent_response`` steps carry ``text_delta``) and
one ``result`` (``status``, ``response``, ``error``, ``usage``). Diagnostics go
to stderr. ``agy models`` lists slugs such as ``gemini-4-neon-high``; the
effort is part of the slug. Headless runs never silently fall back to another
model, and a signed-out run exits with ``authentication required``.
"""

import json
import os
import queue
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List
from uuid import uuid4

import requests

from . import transport
from .store import ResolvedCredentials
from .types import ModelCall, ModelTokenUsage, ProviderError

LABEL = "Antigravity CLI"
_SLUG = re.compile(r"^(?:gemini|gemma)[a-z0-9.-]*$")
_MODELS_TTL_SECONDS = 10 * 60
_MODELS_TIMEOUT_SECONDS = 60
_DEFAULT_TURN_SECONDS = 30 * 60
_START_GRACE_SECONDS = 45


def is_gemini_model(model: object) -> bool:
    return isinstance(model, str) and model.strip().lower().startswith(("gemini", "gemma"))


# --------------------------------------------------------------------------
# The executable
# --------------------------------------------------------------------------


def executable_candidates(env: Dict[str, str] | None = None) -> List[Path]:
    env = os.environ if env is None else env
    found: List[Path] = []
    for name in ("CHATMOCK_AGY_BINARY", "AGY_BINARY"):
        value = (env.get(name) or "").strip()
        if value:
            found.append(Path(value))
    # The documented default install location (the runtime's PATH is closed).
    local = (env.get("LOCALAPPDATA") or "").strip()
    if local:
        found.append(Path(local) / "agy" / "bin" / ("agy.exe" if os.name == "nt" else "agy"))
    home = (env.get("USERPROFILE") or env.get("HOME") or "").strip()
    if home:
        found.append(Path(home) / ".local" / "bin" / "agy")
    on_path = shutil.which("agy")
    if on_path:
        found.append(Path(on_path))
    return found


def executable() -> str:
    for candidate in executable_candidates():
        if candidate.is_file():
            return str(candidate)
    raise ProviderError(
        "Gemini now runs through Google's own Antigravity CLI, and it is not installed. "
        "Install it (PowerShell: irm https://antigravity.google/cli/install.ps1 | iex), "
        "run `agy` once to sign in, then send your message again.",
        status_code=503,
        phase="prepare",
        replay_safe=True,
        code="antigravity_cli_missing",
    )


def _workspace() -> Path:
    """An empty folder of Breadboard's own as the agent's workspace, so its file
    tools never land in the person's projects."""
    from ..utils import get_home_dir

    path = Path(get_home_dir()) / "antigravity-workspace"
    path.mkdir(parents=True, exist_ok=True)
    return path


# --------------------------------------------------------------------------
# Updates, without a terminal window
# --------------------------------------------------------------------------
#
# Left alone, agy checks for an update at most every 15 minutes by starting a
# detached copy of itself (``agy --bg-updater``). A detached process has no
# console, so the ``agy --version`` that copy runs is given a new, visible one:
# a Windows Terminal window flashed up whenever a chat or a model-list probe
# crossed the 15-minute mark (caught 2026-12-19). Every copy Breadboard starts
# therefore runs with agy's own switch for that turned on, and Breadboard runs
# the official ``agy update`` itself on the same cadence, hidden, where the
# version check stays inside the hidden console it inherits.

_UPDATE_INTERVAL_SECONDS = 15 * 60
_UPDATE_TIMEOUT_SECONDS = 10 * 60
_HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_update_lock = threading.Lock()
_last_update: float | None = None


def _environment() -> Dict[str, str]:
    env = dict(os.environ)
    # agy 1.6.1 accepts "true"; "1" is ignored.
    env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
    return env


def _keep_current() -> None:
    """Start ``agy update`` in the background, at most once per interval."""
    global _last_update
    if (os.environ.get("AGY_CLI_DISABLE_AUTO_UPDATE") or "").strip().lower() == "true":
        return  # the person turned agy's updates off themselves
    with _update_lock:
        now = time.monotonic()
        if _last_update is not None and now - _last_update < _UPDATE_INTERVAL_SECONDS:
            return
        _last_update = now
    threading.Thread(target=_update, name="agy-update", daemon=True).start()


def _update() -> None:
    try:
        subprocess.run(
            [executable(), "update"],
            capture_output=True,
            timeout=_UPDATE_TIMEOUT_SECONDS,
            stdin=subprocess.DEVNULL,
            cwd=str(_workspace()),
            env=_environment(),
            check=False,
            creationflags=_HIDDEN,
        )
    except (ProviderError, OSError, subprocess.SubprocessError):
        pass


def _kill(process: "subprocess.Popen[bytes]") -> None:
    if process.poll() is not None:
        return
    if os.name == "nt":
        taskkill = Path(os.environ.get("SystemRoot") or r"C:\Windows") / "System32" / "taskkill.exe"
        try:
            subprocess.run([str(taskkill), "/T", "/F", "/PID", str(process.pid)], capture_output=True, timeout=15, check=False)
        except (OSError, subprocess.SubprocessError):
            pass
    try:
        process.kill()
    except OSError:
        pass


# --------------------------------------------------------------------------
# Models
# --------------------------------------------------------------------------

_models_lock = threading.Lock()
_models_cache: tuple[float, List[str]] | None = None


def parse_models(output: str) -> List[str]:
    slugs: List[str] = []
    for line in output.splitlines():
        token = line.strip().split(None, 1)[0] if line.strip() else ""
        token = token.strip("`*-•").lower()
        if _SLUG.match(token) and token not in slugs:
            slugs.append(token)
    return slugs


def available_models(*, refresh: bool = False) -> List[str]:
    """``agy models``, cached. [] when the CLI is missing or signed out."""
    global _models_cache
    with _models_lock:
        if not refresh and _models_cache and time.time() - _models_cache[0] < _MODELS_TTL_SECONDS:
            return list(_models_cache[1])
    _keep_current()
    try:
        completed = subprocess.run(
            [executable(), "models"],
            capture_output=True,
            timeout=_MODELS_TIMEOUT_SECONDS,
            stdin=subprocess.DEVNULL,
            cwd=str(_workspace()),
            env=_environment(),
            check=False,
            creationflags=_HIDDEN,
        )
        slugs = parse_models(completed.stdout.decode("utf-8", "replace")) if completed.returncode == 0 else []
    except (ProviderError, OSError, subprocess.SubprocessError):
        slugs = []
    with _models_lock:
        _models_cache = (time.time(), slugs)
    return list(slugs)


def cached_models() -> List[str]:
    """The last ``agy models`` answer without running the CLI on this thread."""
    with _models_lock:
        cache = _models_cache
    if cache is None:
        threading.Thread(target=available_models, name="agy-models", daemon=True).start()
        return []
    if time.time() - cache[0] >= _MODELS_TTL_SECONDS:
        threading.Thread(target=available_models, kwargs={"refresh": True}, name="agy-models", daemon=True).start()
    return list(cache[1])


_EFFORT_SUFFIX = re.compile(r"-(?:low|medium|high|xhigh|max)$")


def resolve_slug(model: str, effort: str | None = None) -> str:
    """The ``agy`` slug for a Breadboard id.

    Exact slugs pass through. Ids the CLI does not list (the proxy's names,
    such as ``gemini-3.5-flash-lite``, or a bare ``gemini-4-neon``) map to the
    closest model it does: the same base at its default effort, else the
    newest flash for flash/lite ids. Headless ``agy`` refuses unknown models
    rather than falling back, so guessing nothing is worse than this.
    """
    wanted = model.strip().lower()
    models = cached_models()
    base = _EFFORT_SUFFIX.sub("", wanted)
    # The picker's intelligence mode, when this model has that variant.
    if effort and f"{base}-{effort}" in models:
        return f"{base}-{effort}"
    if not models or wanted in models:
        return wanted
    same_base = [m for m in models if _EFFORT_SUFFIX.sub("", m) == base]
    for effort in ("high", "medium", "xhigh", "low"):
        if f"{base}-{effort}" in same_base:
            return f"{base}-{effort}"
    if same_base:
        return same_base[0]
    if "flash" in wanted or "lite" in wanted:
        flashes = [m for m in models if "flash" in m and "image" not in m]
        if flashes:
            lite = "lite" in wanted
            return next((m for m in flashes if m.endswith("-medium")), flashes[0]) if lite else next(
                (m for m in flashes if m.endswith("-high")), flashes[0]
            )
    return wanted


# --------------------------------------------------------------------------
# One headless turn
# --------------------------------------------------------------------------


def _prompt(payload: Dict[str, Any]) -> str:
    from .chatgpt_web import compose_prompt

    messages = payload.get("messages") if isinstance(payload.get("messages"), list) else []
    # tools=None on purpose: Breadboard's tools are never handed to Antigravity
    # (see the module docstring).
    return compose_prompt(messages, None)


def _error(message: str, *, status: int = 502, replay_safe: bool = False, code: str | None = None) -> ProviderError:
    return ProviderError(message, status_code=status, phase="upstream", replay_safe=replay_safe, code=code)


def _classify_failure(text: str) -> ProviderError:
    lowered = text.lower()
    if (
        "authentication required" in lowered
        or "not signed in" in lowered
        or "please sign in" in lowered
        or ("login" in lowered and "required" in lowered)
    ):
        return _error(
            "The Antigravity CLI is signed out. Run `agy` once in a terminal to sign in, then send your message again.",
            status=401,
            replay_safe=True,
            code="antigravity_signed_out",
        )
    if "terms of service" in lowered or "has been disabled" in lowered:
        return _error(
            "Google has suspended Antigravity on this account. Appeal at Google to restore it; "
            f"until then Gemini cannot answer. ({text.strip()[:300]})",
            status=403,
            replay_safe=True,
            code="antigravity_suspended",
        )
    if "quota" in lowered or "resource_exhausted" in lowered or "rate limit" in lowered or "429" in lowered:
        return _error(f"Antigravity quota exhausted: {text.strip()[:300]}", status=429, replay_safe=True, code="http_error")
    if "unknown model" in lowered or "invalid model" in lowered:
        return _error(f"Antigravity does not offer this model: {text.strip()[:300]}", status=400, replay_safe=True)
    return _error(f"The Antigravity CLI failed: {text.strip()[:500] or 'no answer'}")


def _turn_seconds() -> int:
    try:
        return max(30, int(os.environ.get("CHATMOCK_AGY_TURN_SECONDS") or _DEFAULT_TURN_SECONDS))
    except ValueError:
        return _DEFAULT_TURN_SECONDS


def run_turn(
    prompt: str,
    slug: str,
    *,
    on_text: Callable[[str], None] | None = None,
    cancel: threading.Event | None = None,
) -> Dict[str, Any]:
    """One headless ``agy`` turn. Returns ``{"text", "usage"}`` or raises ProviderError."""
    # No -p: it takes the prompt as its own value (agy 1.5.25 refuses
    # `-p --input-format ...`), and stream-json input reads the prompt from
    # stdin anyway.
    command = [
        executable(),
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--disable-slash-commands",
        "--model", slug,
        "--print-timeout", f"{_turn_seconds()}s",
    ]
    _keep_current()
    process = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(_workspace()),
        env=_environment(),
        creationflags=_HIDDEN,
    )
    stderr_lines: List[str] = []

    def drain_stderr() -> None:
        assert process.stderr is not None
        for raw in process.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            stderr_lines.append(line)
            del stderr_lines[:-50]
            # Signed out, agy prints a sign-in URL and waits 60 s for a code
            # nobody here can paste. Fail now instead.
            if "authentication required" in line.lower():
                _kill(process)

    threading.Thread(target=drain_stderr, name="agy-stderr", daemon=True).start()
    watchdog_stop = threading.Event()

    def watchdog() -> None:
        deadline = time.monotonic() + _turn_seconds() + 60
        while not watchdog_stop.wait(0.5):
            if (cancel is not None and cancel.is_set()) or time.monotonic() > deadline:
                _kill(process)
                return

    threading.Thread(target=watchdog, name="agy-watchdog", daemon=True).start()
    try:
        assert process.stdin is not None and process.stdout is not None
        line = json.dumps({"event": "user", "message": {"content": [{"type": "text", "text": prompt}]}}, ensure_ascii=False)
        try:
            process.stdin.write(line.encode("utf-8") + b"\n")
            process.stdin.close()  # one turn: closing stdin ends the session after its result
        except OSError:
            pass
        text: List[str] = []
        result: Dict[str, Any] | None = None
        for raw in process.stdout:
            try:
                event = json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            if event.get("event") == "step_update":
                step = event.get("step_update") or {}
                delta = step.get("text_delta")
                if step.get("step_type") == "agent_response" and isinstance(delta, str) and delta:
                    text.append(delta)
                    if on_text is not None:
                        on_text(delta)
            elif event.get("event") == "result":
                result = event.get("result") if isinstance(event.get("result"), dict) else {}
        process.wait(timeout=30)
    finally:
        watchdog_stop.set()
        _kill(process)
    if cancel is not None and cancel.is_set():
        raise ProviderError("The request was cancelled before Antigravity finished.", phase="receive")
    diagnostics = "\n".join(stderr_lines)
    if result is None:
        raise _classify_failure(diagnostics or f"agy exited with code {process.returncode}")
    if str(result.get("status") or "").upper() != "SUCCESS":
        error = result.get("error")
        message = error.get("message") if isinstance(error, dict) else error
        raise _classify_failure(f"{message or result.get('status')}\n{diagnostics}")
    answer = result.get("response") if isinstance(result.get("response"), str) else "".join(text)
    usage = result.get("usage") if isinstance(result.get("usage"), dict) else {}
    return {"text": answer, "usage": usage}


# --------------------------------------------------------------------------
# The provider-client interface dispatch calls
# --------------------------------------------------------------------------


def _usage(usage: Dict[str, Any]) -> Dict[str, int]:
    prompt = int(usage.get("input_tokens") or 0)
    completion = int(usage.get("output_tokens") or 0) + int(usage.get("thinking_tokens") or 0)
    return {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": int(usage.get("total_tokens") or prompt + completion)}


def _response(content: bytes, content_type: str) -> requests.Response:
    response = requests.Response()
    response.status_code = 200
    response.headers["Content-Type"] = content_type
    response.encoding = "utf-8"
    response._content = content
    response._content_consumed = True
    response.url = "antigravity-cli://local"
    return response


class _LiveBody:
    """A ``Response.raw`` stand-in that relays a generator as it produces bytes."""

    def __init__(self, chunks: Iterator[bytes], on_close: Callable[[], None]) -> None:
        self._chunks = chunks
        self._on_close = on_close

    def stream(self, _chunk_size: int = 0, decode_content: bool = True) -> Iterator[bytes]:
        yield from self._chunks

    def read(self, *_args: Any, **_kwargs: Any) -> bytes:
        return b"".join(self._chunks)

    def close(self) -> None:
        self._on_close()


def _wants_images(payload: Dict[str, Any]) -> bool:
    modalities = payload.get("modalities")
    return isinstance(modalities, list) and "image" in modalities


def request_chat(
    _credentials: ResolvedCredentials,
    payload: Dict[str, Any],
    upstream_model: str,
    *,
    stream: bool,
    allow_preconnect_retry: bool = True,
    client_gone: Callable[[], bool] | None = None,
) -> requests.Response:
    del allow_preconnect_retry
    if _wants_images(payload) or "image" in upstream_model.lower():
        raise _error(
            "The Antigravity CLI answers in text only, so it cannot generate images.",
            status=400,
            replay_safe=True,
            code="antigravity_no_images",
        )
    prompt = _prompt(payload)
    if not prompt.strip():
        raise _error("The request had no message to send.", status=400)
    effort = payload.get("reasoning_effort")
    slug = resolve_slug(upstream_model, effort.strip().lower() if isinstance(effort, str) else None)
    public_model = f"cliproxy/{upstream_model}"
    completion_id = f"chatcmpl-{uuid4().hex}"
    created = int(time.time())

    if not stream:
        cancel = threading.Event()
        stop = threading.Event()
        if client_gone is not None:
            def watch() -> None:
                while not stop.wait(1.0):
                    if client_gone():
                        cancel.set()
                        return
            threading.Thread(target=watch, name="agy-client-watch", daemon=True).start()
        try:
            outcome = run_turn(prompt, slug, cancel=cancel)
        finally:
            stop.set()
        body = transport.chat_completion(
            completion_id=completion_id,
            created=created,
            model=public_model,
            content=outcome["text"],
            finish_reason="stop",
            tool_calls=None,
            usage=_usage(outcome["usage"]),
        )
        return _response(json.dumps(body, ensure_ascii=False).encode("utf-8"), "application/json")

    include_usage = bool(isinstance(payload.get("stream_options"), dict) and payload["stream_options"].get("include_usage"))
    events: "queue.Queue[Any]" = queue.Queue()
    cancel = threading.Event()
    done = threading.Event()
    outcome: Dict[str, Any] = {}

    def work() -> None:
        try:
            outcome["result"] = run_turn(prompt, slug, on_text=events.put, cancel=cancel)
        except BaseException as exc:  # noqa: BLE001 - handed to the reader
            outcome["error"] = exc
        finally:
            done.set()
            events.put(None)

    threading.Thread(target=work, name="agy-turn", daemon=True).start()

    # Hold the response until the first text or the end, so a quick refusal
    # (signed out, suspended, quota) still reaches dispatch as an error it can
    # fall back on instead of a stream that dies.
    first: List[str] = []
    deadline = time.monotonic() + _START_GRACE_SECONDS
    while time.monotonic() < deadline:
        try:
            piece = events.get(timeout=0.5)
        except queue.Empty:
            continue
        if piece is not None:
            first.append(piece)
        break
    if not first and done.is_set() and "error" in outcome:
        raise outcome["error"]

    def chunk(delta: Dict[str, Any] | None = None, **extra: Any) -> bytes:
        return transport.sse_chunk(
            transport.chat_chunk(completion_id=completion_id, created=created, model=public_model, delta=delta or {}, **extra)
        )

    def generate() -> Iterator[bytes]:
        yield chunk({"role": "assistant", "content": ""})
        emitted = bool(first)
        for piece in first:
            yield chunk({"content": piece})
        ended = done.is_set() and not first  # the turn already ended with no text
        while not ended:
            try:
                piece = events.get(timeout=15)
            except queue.Empty:
                yield chunk()  # keeps the caller's stale-stream watchdog fed
                continue
            if piece is None:
                break
            emitted = True
            yield chunk({"content": piece})
        if "error" in outcome:
            raise outcome["error"]
        result = outcome.get("result") or {}
        if not emitted and result.get("text"):
            yield chunk({"content": result["text"]})  # short answers can arrive as one DONE
        yield chunk(finish_reason="stop", usage=_usage(result.get("usage") or {}) if include_usage else None)
        yield transport.SSE_DONE

    response = requests.Response()
    response.status_code = 200
    response.headers["Content-Type"] = "text/event-stream"
    response.encoding = "utf-8"
    response.raw = _LiveBody(generate(), on_close=lambda: None if done.is_set() else cancel.set())
    response.url = "antigravity-cli://local"
    return response


def call_model(call: ModelCall, credentials: ResolvedCredentials, upstream_model: str) -> str:
    messages: List[Dict[str, Any]] = []
    if isinstance(call.system, str) and call.system.strip():
        messages.append({"role": "system", "content": call.system})
    messages.extend(call.messages or [])
    payload: Dict[str, Any] = {"messages": messages}
    if isinstance(call.reasoning_effort, str) and call.reasoning_effort.strip():
        payload["reasoning_effort"] = call.reasoning_effort
    response = request_chat(credentials, payload, upstream_model, stream=False)
    body = response.json()
    usage = body.get("usage") or {}
    call.usage_out = ModelTokenUsage(
        input_tokens=int(usage.get("prompt_tokens", 0)),
        output_tokens=int(usage.get("completion_tokens", 0)),
        total_tokens=int(usage.get("total_tokens", 0)),
    )
    return str(body["choices"][0]["message"].get("content") or "")
