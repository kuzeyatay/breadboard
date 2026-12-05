"""The humanizer's loopback HTTP surface.

Since 2026-12-02 there is no rewriting model here. The agent writes rewrites
itself (the /humanize skill's loop); this service is the local judge it loops
on: a pinned AI-text detector and the fact/meaning/style checks.

  GET  /health   detector state, versions
  POST /check    {original, rewrite} -> per-paragraph scores and flags
  POST /detect   {texts} -> P(machine-written) per text
  POST /humanize 410: the local rewriter was removed

Standard library, one caller (Breadboard's own server over 127.0.0.1 with a
per-launch bearer). Logging discipline is a hard rule: every log line is a
count, a duration or a category name; no code path logs text.
"""

from __future__ import annotations

import hmac
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import metadata
from typing import Any

from . import DEFAULT_IDLE_UNLOAD_SECONDS, MAX_REQUEST_BYTES, SERVICE_VERSION
from .checker import check_rewrite
from .detector import DETECTOR_LABEL, DETECTOR_REVISION, AIDetector
from .schemas import CheckRequest, DetectRequest, HealthResponse

#: How much of an over-sized body is read and thrown away before the connection
#: is simply dropped. Nothing is kept; this only buys the caller a real 413.
MAX_DRAIN_BYTES = 16 * 1024 * 1024

REMOVED_DETAIL = (
    "Breadboard no longer runs a local rewriting model. The agent writes the rewrite "
    "and checks it with humanize_check."
)


def log(event: str, **fields: Any) -> None:
    """Structured, and structurally incapable of carrying user text."""
    payload = " ".join(str(key) + "=" + str(value) for key, value in fields.items())
    sys.stdout.write("[humanizer] " + event + (" " + payload if payload else "") + "\n")
    sys.stdout.flush()


def _version(package: str) -> str:
    try:
        return metadata.version(package)
    except metadata.PackageNotFoundError:
        return ""


class _Handler(BaseHTTPRequestHandler):
    server_version = "BreadboardHumanizer/" + SERVICE_VERSION
    protocol_version = "HTTP/1.1"
    secret: str = ""
    #: The local AI-text detector behind every score; None disables scoring.
    detector: Any = None

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    # -- helpers ----------------------------------------------------------
    def _send(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        if not self.secret:
            return False
        header = self.headers.get("Authorization", "")
        if not header.lower().startswith("bearer "):
            return False
        return hmac.compare_digest(header[7:].strip(), self.secret)

    def _read_body(self, max_bytes: int = MAX_REQUEST_BYTES) -> tuple[dict[str, Any] | None, str]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None, "invalid_content_length"
        if length <= 0:
            return None, "empty_body"
        if length > max_bytes:
            # Read and drop in bounded pieces: answering without reading resets
            # the connection on Windows, buffering makes the limit useless.
            remaining = min(length, MAX_DRAIN_BYTES)
            while remaining > 0:
                chunk = self.rfile.read(min(65_536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            return None, "request_too_large"
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception:
            return None, "invalid_json"
        return (parsed, "") if isinstance(parsed, dict) else (None, "invalid_json")

    # -- routes -----------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?")[0] != "/health":
            self._send(404, {"error": "not_found"})
            return
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
            return
        detector = self.detector
        state = detector_state(detector)
        installed = bool(detector is not None and detector.installed())
        loaded = bool(detector is not None and detector.loaded)
        progress = getattr(detector, "install_progress", None) if detector is not None else None
        response = HealthResponse(
            status="degraded" if state == "error" else "ok",
            modelState="loaded" if loaded else ("installed_not_loaded" if installed else "not_installed"),
            serviceVersion=SERVICE_VERSION,
            pythonVersion=sys.version.split()[0],
            torchVersion=_version("torch"),
            transformersVersion=_version("transformers"),
            cudaVersion="",
            modelId=DETECTOR_LABEL,
            modelRevision=DETECTOR_REVISION,
            device=detector.device if detector is not None else "unloaded",
            dtype="",
            modelLoaded=loaded,
            modelInstalled=installed,
            busy=False,
            detail=(
                detector_install_detail(progress)
                if state in {"installing", "error"} and not installed
                else (detector.load_error if detector is not None else "")
            ),
            detectorState=state,
        )
        self._send(200, response.model_dump(by_alias=True, mode="json"))

    def do_POST(self) -> None:  # noqa: N802
        route = self.path.split("?")[0]
        if route not in {"/check", "/detect", "/humanize", "/cancel"}:
            self._send(404, {"error": "not_found"})
            return
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
            return
        payload, reason = self._read_body()
        if payload is None:
            if reason == "request_too_large":
                log("request_too_large")
                self.close_connection = True
            self._send(413 if reason == "request_too_large" else 400, {"error": reason})
            return
        if route in {"/humanize", "/cancel"}:
            self._send(410, {"error": "humanizer_removed", "detail": REMOVED_DETAIL})
            return
        if route == "/detect":
            self._handle_detect(payload)
            return
        self._handle_check(payload)

    def _ready_detector(self) -> tuple[Any, dict[str, Any] | None]:
        """The detector if it can score now, else (None, why-not payload)."""
        detector = self.detector
        if detector is None:
            return None, {"error": "detector_disabled", "detail": "The AI-text detector is switched off."}
        if not detector.installed():
            progress = detector.start_install()
            if progress and progress.get("error"):
                return None, {"error": "detector_install_failed", "detail": detector_install_detail(progress)}
            # Still downloading: callers may wait and ask again.
            return None, {
                "error": "detector_installing",
                "detail": detector_install_detail(progress),
                "retryAfterSeconds": 15,
            }
        return detector, None

    def _handle_check(self, payload: dict[str, Any]) -> None:
        try:
            request = CheckRequest.model_validate(payload)
        except Exception as error:
            self._send(422, {"error": "invalid_request", "detail": str(error)[:2_000]})
            return
        started = time.monotonic()
        detector, unavailable = self._ready_detector()
        try:
            report = check_rewrite(request.original, request.rewrite, detector)
        except Exception as error:  # noqa: BLE001 - flags still matter without scores
            log("detector_failed", category=type(error).__name__)
            report = check_rewrite(request.original, request.rewrite, None)
            unavailable = {"error": "detector_unavailable", "detail": type(error).__name__}
        report["detector"] = {
            "model": DETECTOR_LABEL,
            "revision": DETECTOR_REVISION,
            "device": detector.device if detector is not None else "unloaded",
            "unavailable": unavailable,
        }
        log(
            "check",
            paragraphs=len(report["paragraphs"]),
            revise=len(report["revise"]),
            ms=int((time.monotonic() - started) * 1000),
        )
        self._send(200, report)

    def _handle_detect(self, payload: dict[str, Any]) -> None:
        try:
            request = DetectRequest.model_validate(payload)
        except Exception as error:
            self._send(422, {"error": "invalid_request", "detail": str(error)[:2_000]})
            return
        detector, unavailable = self._ready_detector()
        if detector is None:
            self._send(409, unavailable or {})
            return
        try:
            scores = detector.score(request.texts)
        except Exception as error:  # noqa: BLE001
            log("detector_failed", category=type(error).__name__)
            self._send(503, {"error": "detector_unavailable", "detail": type(error).__name__})
            return
        self._send(
            200,
            {
                "model": DETECTOR_LABEL,
                "revision": DETECTOR_REVISION,
                "device": detector.device,
                "scores": [score.as_dict() for score in scores],
            },
        )


def detector_state(detector: Any) -> str:
    if detector is None:
        return "not_installed"
    if detector.installed():
        return "error" if detector.load_error else "ready"
    progress = detector.install_progress
    if progress and progress.get("error"):
        return "error"
    return "installing" if progress else "not_installed"


def detector_install_detail(progress: dict[str, Any] | None) -> str:
    if progress and progress.get("error"):
        return str(progress["error"])
    return "The local AI-text detector is downloading (about 1.7 GB). Scores appear once it finishes."


def build_handler(secret: str, detector: Any = None) -> type[_Handler]:
    """A handler class bound to one secret and one detector."""
    return type("_BoundHandler", (_Handler,), {"secret": secret, "detector": detector})


def _unload_when_idle(detector: AIDetector, idle_seconds: float) -> None:
    """Give the 1.7 GB classifier's memory back after a quiet spell."""
    while True:
        time.sleep(max(5.0, min(60.0, idle_seconds / 4)))
        if detector.loaded and time.monotonic() - detector.last_used > idle_seconds:
            detector.unload()
            log("detector_unloaded", reason="idle")


def _watch_runtime_stop(server: ThreadingHTTPServer) -> None:
    if os.environ.get("BREADBOARD_RUNTIME_V2_ACTIVE") != "true" or sys.stdin is None:
        return
    try:
        # Only the stop reader owns this pipe. Native Windows libraries and
        # child interpreters can block on stdin while the reader waits on it.
        stdin_fd = sys.stdin.fileno()
        with open(os.devnull, "rb", buffering=0) as empty_input:
            control = os.fdopen(os.dup(stdin_fd), "rb", buffering=0)
            try:
                os.dup2(empty_input.fileno(), stdin_fd)
            except OSError:
                control.close()
                raise
    except (OSError, ValueError):
        return

    def wait_for_stop() -> None:
        with control:
            try:
                record = control.readline(1025)
                if len(record) > 1024 or not record.endswith(b"\n"):
                    return
                command = json.loads(record)
            except (OSError, ValueError, RecursionError):
                return
        if (
            isinstance(command, dict)
            and command.keys() == {"type", "force"}
            and command["type"] == "stop"
            and command["force"] is False
        ):
            server.shutdown()

    try:
        threading.Thread(target=wait_for_stop, name="runtime-stop", daemon=True).start()
    except RuntimeError:
        control.close()
        print("Runtime shutdown listener unavailable", file=sys.stderr, flush=True)


def serve(
    host: str,
    port: int,
    secret: str,
    device: str = "auto",
    idle_seconds: float | None = None,
) -> None:
    # Installed on first use (a /check or /detect request), never at startup.
    detector = AIDetector(device=device)
    idle = DEFAULT_IDLE_UNLOAD_SECONDS if idle_seconds is None else idle_seconds
    if idle > 0:
        threading.Thread(target=_unload_when_idle, args=(detector, idle), daemon=True).start()
    server = ThreadingHTTPServer((host, port), build_handler(secret, detector))
    server.daemon_threads = True
    log("listening", host=host, port=server.server_port, detector=DETECTOR_REVISION[:12], device=device)
    try:
        _watch_runtime_stop(server)
        server.serve_forever()
    finally:
        detector.unload()
        server.server_close()
