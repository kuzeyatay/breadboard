from __future__ import annotations

from concurrent.futures import Future, ThreadPoolExecutor
import io
import json
import logging
import os
import selectors
import sys
import threading
import time
from typing import TYPE_CHECKING, Any, BinaryIO

from werkzeug.serving import ThreadedWSGIServer, WSGIRequestHandler

from .temp_cleanup import TempCleanupWorker

if TYPE_CHECKING:
    from _typeshed.wsgi import WSGIEnvironment
    from werkzeug.sansio.utils import _TSSLContextArg
    from werkzeug.serving import WSGIApplication


# Werkzeug 3.1.x asks the buffered socket reader for 10 MB at a time when it
# discards unread request data after the application returns.  A 64 KiB read is
# large enough to drain efficiently without requiring a fresh 10 MB allocation
# for every request.
_DRAIN_READ_SIZE = 64 * 1024
_DEFAULT_MAX_REQUEST_WORKERS = 32


class _ManagedRequestReader(io.RawIOBase):
    """Wake blocked socket reads without applying a timeout to the response."""

    def __init__(self, stream: BinaryIO, server: BoundedThreadPoolWSGIServer) -> None:
        self.stream = stream
        self.server = server
        self.received_bytes = False
        self.selector = selectors.DefaultSelector()
        self.selector.register(stream, selectors.EVENT_READ)

    def readable(self) -> bool:
        return True

    def fileno(self) -> int:
        return self.stream.fileno()

    def readinto(self, buffer: Any) -> int | None:
        if not len(buffer):
            return 0
        # A partial upload can exhaust the same pool as idle browser sockets.
        # Measure silence between reads only. An active upload can keep making
        # progress, and model inference and streaming never use this deadline.
        started = time.monotonic()
        while not self.server.closing.is_set():
            if self.selector.select(0.25):
                break
            if self.server.requests_waiting.is_set() and (
                not self.received_bytes or time.monotonic() - started >= 1.0
            ):
                raise ConnectionAbortedError("Releasing a stalled connection for a waiting request")
        else:
            # HTTP parsers can interpret EOF as the end of partial headers.
            raise ConnectionAbortedError("ChatMock is shutting down")
        count = self.stream.readinto(buffer)
        if count:
            self.received_bytes = True
        return count

    def close(self) -> None:
        try:
            self.selector.close()
            self.stream.close()
        finally:
            super().close()


class _BoundedDrainReader:
    """Limit allocations made by Werkzeug's post-response body drain."""

    def __init__(self, stream: BinaryIO, max_read_size: int) -> None:
        self.stream = stream
        self.max_read_size = max_read_size

    def read(self, size: int = -1) -> bytes:
        if size < 0 or size > self.max_read_size:
            size = self.max_read_size
        return self.stream.read(size)

    def __getattr__(self, name: str) -> Any:
        return getattr(self.stream, name)


class MemoryEfficientWSGIRequestHandler(WSGIRequestHandler):
    """Run Werkzeug's residual request-body drain in bounded chunks.

    ``make_environ`` first gives the application the original request stream,
    then replaces only the handler's later reference with a bounded reader.
    Request parsing therefore keeps its normal WSGI semantics, while the
    discard loop in ``WSGIRequestHandler.run_wsgi`` cannot request a 10 MB
    temporary buffer.  ``run_wsgi`` restores the original stream before the
    base request handler performs connection cleanup.
    """

    drain_read_size = _DRAIN_READ_SIZE

    def setup(self) -> None:
        if not isinstance(self.server, BoundedThreadPoolWSGIServer) or not self.server.managed_http:
            super().setup()
            return
        self.rbufsize = 0
        super().setup()
        self._request_reader = _ManagedRequestReader(self.rfile, self.server)
        self.rfile = io.BufferedReader(self._request_reader)

    def handle_one_request(self) -> None:
        if hasattr(self, "_request_reader"):
            self._request_reader.received_bytes = False
        super().handle_one_request()

    def make_environ(self) -> WSGIEnvironment:
        environ = super().make_environ()
        self.rfile = _BoundedDrainReader(self.rfile, self.drain_read_size)  # type: ignore[assignment]
        return environ

    def run_wsgi(self) -> None:
        try:
            super().run_wsgi()
        finally:
            if isinstance(self.rfile, _BoundedDrainReader):
                self.rfile = self.rfile.stream


class BoundedThreadPoolWSGIServer(ThreadedWSGIServer):
    """Serve concurrent requests with a fixed-size reusable thread pool.

    Werkzeug's development server normally creates one new OS thread for every
    accepted connection. Long-running Council requests can overlap health and
    recovery probes for hours, so an unbounded server can eventually fail in
    ``threading.Thread.start`` and take the whole desktop stack down. A fixed
    pool preserves concurrency while applying backpressure in an in-process
    queue instead of consuming an unbounded number of OS threads.
    """

    def __init__(
        self,
        host: str,
        port: int,
        app: WSGIApplication,
        handler: type[WSGIRequestHandler] | None = None,
        passthrough_errors: bool = False,
        ssl_context: _TSSLContextArg | None = None,
        fd: int | None = None,
        *,
        max_workers: int = _DEFAULT_MAX_REQUEST_WORKERS,
    ) -> None:
        if max_workers < 1:
            raise ValueError("max_workers must be positive")
        self.max_request_workers = max_workers
        self.managed_http = ssl_context is None and os.environ.get("BREADBOARD_RUNTIME_V2_ACTIVE") == "true"
        self.closing = threading.Event()
        self.requests_waiting = threading.Event()
        self._admission_lock = threading.Lock()
        self._submission_lock = threading.Lock()
        self._outstanding = 0
        self._request_executor = ThreadPoolExecutor(
            max_workers=max_workers,
            thread_name_prefix="chatmock-http",
        )
        try:
            super().__init__(
                host,
                port,
                app,
                handler,
                passthrough_errors,
                ssl_context,
                fd,
            )
        except BaseException:
            self._request_executor.shutdown(wait=False, cancel_futures=True)
            raise

    def process_request(self, request: Any, client_address: Any) -> None:
        if self.managed_http:
            with self._admission_lock:
                # Bound accepted sockets as well as running threads. Keep one
                # listen backlog of waiting work beyond the active workers.
                admitted = self._outstanding < self.max_request_workers + self.request_queue_size
                if admitted:
                    self._outstanding += 1
                    if self._outstanding > self.max_request_workers:
                        self.requests_waiting.set()
            if not admitted:
                self.shutdown_request(request)
                return
        # ThreadPoolExecutor can enqueue a request and then raise while
        # starting a new thread. A later successful submission must never
        # dispatch that rejected request against an already closed socket.
        submitted = False

        def serve_if_submitted() -> None:
            with self._submission_lock:
                if not submitted:
                    return
            self.process_request_thread(request, client_address)

        try:
            with self._submission_lock:
                future = self._request_executor.submit(serve_if_submitted)
                submitted = True
        except (RuntimeError, OSError, MemoryError):
            # The executor is shutting down or the OS refused another worker.
            # Close this connection without killing the accept loop; existing
            # durable callers can recover by receipt on their next attempt.
            if self.managed_http:
                self._release_admission()
            self.shutdown_request(request)
            return
        if self.managed_http:
            def finished(done: Future[None]) -> None:
                self._release_admission()
                if done.cancelled():
                    self.shutdown_request(request)

            future.add_done_callback(finished)

    def _release_admission(self) -> None:
        with self._admission_lock:
            self._outstanding -= 1
            if self._outstanding <= self.max_request_workers:
                self.requests_waiting.clear()

    def server_close(self) -> None:
        self.closing.set()
        try:
            super().server_close()
        finally:
            self._request_executor.shutdown(wait=True, cancel_futures=True)


def _watch_runtime_stop(server: BoundedThreadPoolWSGIServer) -> None:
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
                if not record:
                    return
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
        threading.Thread(target=wait_for_stop, name="chatmock-runtime-stop", daemon=True).start()
    except RuntimeError:
        control.close()
        logging.getLogger(__name__).exception("Runtime shutdown listener unavailable")


def run_memory_efficient_server(
    app: WSGIApplication,
    *,
    host: str,
    port: int,
    max_workers: int = _DEFAULT_MAX_REQUEST_WORKERS,
) -> None:
    """Run ChatMock's WSGI app with bounded request concurrency."""

    server = BoundedThreadPoolWSGIServer(
        host,
        port,
        app,
        MemoryEfficientWSGIRequestHandler,
        max_workers=max_workers,
    )
    cleanup = None
    try:
        try:
            cleanup = TempCleanupWorker()
            cleanup.start()
        except (OSError, RuntimeError):
            logging.getLogger(__name__).exception("Temporary-cache cleanup unavailable")
        _watch_runtime_stop(server)
        server.serve_forever()
    finally:
        try:
            if cleanup is not None:
                cleanup.stop()
        finally:
            server.server_close()
