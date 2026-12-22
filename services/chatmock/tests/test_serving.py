from __future__ import annotations

import ast
import inspect
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import Future
from pathlib import Path
from urllib.request import urlopen
from unittest.mock import Mock, patch

from werkzeug.serving import WSGIRequestHandler

from chatmock.cli import cmd_serve
from chatmock.serving import (
    BoundedThreadPoolWSGIServer,
    MemoryEfficientWSGIRequestHandler,
    _BoundedDrainReader,
    run_memory_efficient_server,
)


class _AllocationGuardReader:
    """A deterministic stand-in for a socket under low commit pressure."""

    def __init__(self, payload: bytes, allocation_limit: int) -> None:
        self.payload = payload
        self.allocation_limit = allocation_limit
        self.offset = 0
        self.read_sizes: list[int] = []

    def read(self, size: int = -1) -> bytes:
        self.read_sizes.append(size)
        if size < 0 or size > self.allocation_limit:
            raise MemoryError("simulated low commit pressure")
        data = self.payload[self.offset : self.offset + size]
        self.offset += len(data)
        return data


class ServingTests(unittest.TestCase):
    def test_incomplete_upload_yields_to_waiting_health_and_runtime_stop(self) -> None:
        fixture = Path(__file__).parent / "fixtures" / "managed_server.py"
        with tempfile.TemporaryDirectory() as folder:
            ready = Path(folder) / "port"
            reading = ready.with_suffix(".reading")
            with subprocess.Popen(
                [sys.executable, "-B", str(fixture), str(ready)],
                cwd=Path(__file__).parents[1],
                env={**os.environ, "BREADBOARD_RUNTIME_V2_ACTIVE": "true"},
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            ) as child:
                try:
                    port = ""
                    deadline = time.monotonic() + 30
                    while time.monotonic() < deadline and child.poll() is None:
                        if ready.exists():
                            port = ready.read_text()
                            if port.isdecimal():
                                break
                        time.sleep(0.02)
                    self.assertTrue(port.isdecimal())
                    address = ("127.0.0.1", int(port))
                    header = b"POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\n"

                    def send_partial(stream: socket.socket) -> None:
                        reading.unlink(missing_ok=True)
                        stream.sendall(header + b"ab")
                        deadline = time.monotonic() + 3
                        while not reading.exists() and time.monotonic() < deadline:
                            time.sleep(0.01)
                        self.assertTrue(reading.exists())

                    # A split body still arrives intact.
                    with socket.create_connection(address, timeout=3) as normal:
                        send_partial(normal)
                        normal.sendall(b"cd")
                        self.assertIn(b"200 OK", normal.recv(1024))
                        self.assertTrue(ready.with_suffix(".received").exists())
                    # One slot serves a streaming reply. A stalled sender
                    # in the other must not lock every subsequent probe out.
                    with urlopen(f"http://127.0.0.1:{port}/drain", timeout=4) as active:
                        self.assertEqual(active.read(1), b"a")
                        with socket.create_connection(address, timeout=3) as stalled:
                            send_partial(stalled)
                            with urlopen(f"http://127.0.0.1:{port}/", timeout=3) as response:
                                self.assertEqual(response.read(), b"ok")
                        with socket.create_connection(address, timeout=3) as unfinished:
                            send_partial(unfinished)
                            assert child.stdin is not None
                            child.stdin.write(b'{"type":"stop","force":false}\n')
                            child.stdin.flush()
                            ready.with_suffix(".resume").touch()
                            self.assertEqual(active.read(), b"b")
                            self.assertEqual(child.wait(timeout=3), 0)
                finally:
                    if child.poll() is None:
                        child.kill()
                    child.wait(timeout=3)

    def test_managed_server_accepts_a_split_stop_record_and_exits_cleanly(self) -> None:
        # Publish the bound ephemeral port before serve_forever so the test
        # exercises the real WSGI listener without racing for a fixed port.
        fixture = Path(__file__).parent / "fixtures" / "managed_server.py"
        with tempfile.TemporaryDirectory() as folder:
            ready = Path(folder) / "port"
            with subprocess.Popen(
                [sys.executable, "-B", str(fixture), str(ready)],
                cwd=Path(__file__).parents[1],
                env={**os.environ, "BREADBOARD_RUNTIME_V2_ACTIVE": "true"},
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            ) as child:
                try:
                    port = ""
                    deadline = time.monotonic() + 30
                    while time.monotonic() < deadline and child.poll() is None:
                        if ready.exists():
                            port = ready.read_text()
                            if port.isdecimal():
                                break
                        time.sleep(0.02)
                    if not port.isdecimal():
                        child.kill()
                        diagnostics = child.communicate(timeout=3)[1].decode(errors="replace")
                        self.fail(f"ChatMock did not start its test listener. {diagnostics}")
                    assert child.stdin is not None
                    child.stdin.write(b'{"type":"stop",')
                    child.stdin.flush()
                    with urlopen(f"http://127.0.0.1:{port}/", timeout=2) as response:
                        self.assertEqual(response.read(), b"ok")
                    # A browser can preconnect and remain idle while an ordinary
                    # request on a second connection is answered.
                    address = ("127.0.0.1", int(port))
                    with socket.create_connection(address, timeout=2), socket.create_connection(address, timeout=2) as partial:
                        partial.sendall(b"GET /incomplete HTTP/1.1\r\nHost: local")
                        with urlopen(f"http://127.0.0.1:{port}/", timeout=2) as response:
                            self.assertEqual(response.read(), b"ok")
                        with urlopen(f"http://127.0.0.1:{port}/drain", timeout=3) as active:
                            self.assertEqual(active.read(1), b"a")
                            child.stdin.write(b'"force":false}\n')
                            child.stdin.flush()
                            closing = ready.with_suffix(".closing")
                            deadline = time.monotonic() + 2
                            while not closing.exists() and time.monotonic() < deadline:
                                time.sleep(0.01)
                            self.assertTrue(closing.exists(), "ChatMock did not enter shutdown")
                            ready.with_suffix(".resume").touch()
                            self.assertEqual(active.read(), b"b")
                        try:
                            self.assertEqual(child.wait(timeout=3), 0)
                            self.assertFalse(ready.with_suffix(".unexpected").exists())
                        except subprocess.TimeoutExpired:
                            child.kill()
                            self.fail(child.communicate(timeout=3)[1].decode(errors="replace"))
                finally:
                    if child.poll() is None:
                        child.kill()
                    child.wait(timeout=3)

    def test_managed_queue_releases_slots_after_cancel_and_executor_failure(self) -> None:
        with patch.dict(os.environ, {"BREADBOARD_RUNTIME_V2_ACTIVE": "true"}):
            server = BoundedThreadPoolWSGIServer("127.0.0.1", 0, Mock(), max_workers=1)
        self.addCleanup(server.server_close)
        server.request_queue_size = 1
        active, queued, next_request = Future(), Future(), Future()
        with patch.object(server._request_executor, "submit", side_effect=[
            active, queued, RuntimeError("unavailable"), next_request
        ]) as submit, patch.object(server, "shutdown_request") as close:
            server.process_request("active", None)
            server.process_request("queued", None)
            self.assertTrue(server.requests_waiting.is_set())
            server.process_request("excess", None)
            close.assert_called_once_with("excess")
            self.assertEqual(submit.call_count, 2)
            self.assertTrue(queued.cancel())
            close.assert_called_with("queued")
            self.assertFalse(server.requests_waiting.is_set())
            server.process_request("failed", None)
            close.assert_called_with("failed")
            self.assertFalse(server.requests_waiting.is_set())
            server.process_request("next", None)
            self.assertTrue(server.requests_waiting.is_set())
            active.set_result(None)
            next_request.set_result(None)
            self.assertEqual(server._outstanding, 0)
            self.assertFalse(server.requests_waiting.is_set())

    def test_denied_thread_creation_never_replays_a_closed_request(self) -> None:
        for error in (RuntimeError("thread unavailable"), OSError("denied"), MemoryError()):
            with self.subTest(error=type(error).__name__), patch.dict(
                os.environ, {"BREADBOARD_RUNTIME_V2_ACTIVE": "true"}
            ):
                server = BoundedThreadPoolWSGIServer("127.0.0.1", 0, Mock(), max_workers=1)
                with patch.object(server, "shutdown_request") as close, patch.object(
                    server, "process_request_thread"
                ) as serve:
                    try:
                        with patch.object(threading.Thread, "start", side_effect=error):
                            server.process_request("refused", None)
                        close.assert_called_once_with("refused")
                        self.assertEqual(server._outstanding, 0)
                        server.process_request("accepted", None)
                        server._request_executor.submit(lambda: None).result(timeout=3)
                        serve.assert_called_once_with("accepted", None)
                        self.assertEqual(server._outstanding, 0)
                    finally:
                        server.server_close()

    def test_cleanup_initialization_failure_does_not_prevent_serving(self) -> None:
        with patch("chatmock.serving.BoundedThreadPoolWSGIServer") as server_type, patch(
            "chatmock.serving.TempCleanupWorker", side_effect=OSError("temp unavailable")
        ), self.assertLogs("chatmock.serving", level="ERROR"):
            run_memory_efficient_server(Mock(), host="127.0.0.1", port=0)
        server_type.return_value.serve_forever.assert_called_once()
        server_type.return_value.server_close.assert_called_once()

    def test_cleanup_worker_follows_server_lifecycle_even_on_failure(self) -> None:
        with patch("chatmock.serving.BoundedThreadPoolWSGIServer") as server_type, patch(
            "chatmock.serving.TempCleanupWorker"
        ) as worker_type:
            server = server_type.return_value
            server.serve_forever.side_effect = RuntimeError("server stopped")
            with self.assertRaisesRegex(RuntimeError, "server stopped"):
                run_memory_efficient_server(Mock(), host="127.0.0.1", port=0)
            worker_type.return_value.start.assert_called_once()
            worker_type.return_value.stop.assert_called_once()
            server.server_close.assert_called_once()

    def test_bounded_reader_avoids_werkzeug_allocation_and_drains_all_data(self) -> None:
        # Keep this assertion tied to the pinned dependency. If Werkzeug gains a
        # bounded drain upstream, this local compatibility layer can be removed.
        werkzeug_source = inspect.getsource(WSGIRequestHandler.run_wsgi)
        self.assertIn("self.rfile.read(10_000_000)", werkzeug_source)

        payload = b"x" * (MemoryEfficientWSGIRequestHandler.drain_read_size * 3 + 17)
        unbounded = _AllocationGuardReader(
            payload,
            MemoryEfficientWSGIRequestHandler.drain_read_size,
        )
        with self.assertRaisesRegex(MemoryError, "low commit pressure"):
            unbounded.read(10_000_000)

        guarded = _AllocationGuardReader(
            payload,
            MemoryEfficientWSGIRequestHandler.drain_read_size,
        )
        drain_reader = _BoundedDrainReader(
            guarded,
            MemoryEfficientWSGIRequestHandler.drain_read_size,
        )
        drained = bytearray()
        while chunk := drain_reader.read(10_000_000):
            drained.extend(chunk)

        self.assertEqual(bytes(drained), payload)
        self.assertGreater(len(guarded.read_sizes), 1)
        self.assertLessEqual(
            max(guarded.read_sizes),
            MemoryEfficientWSGIRequestHandler.drain_read_size,
        )

    def test_handler_leaves_wsgi_input_unchanged_and_restores_socket_reader(self) -> None:
        raw_reader = _AllocationGuardReader(
            b"request-body|unread-tail",
            MemoryEfficientWSGIRequestHandler.drain_read_size,
        )
        handler = object.__new__(MemoryEfficientWSGIRequestHandler)
        handler.rfile = raw_reader
        observed: dict[str, object] = {}

        def fake_make_environ(_handler):  # type: ignore[no-untyped-def]
            return {"wsgi.input": raw_reader}

        def fake_run_wsgi(active_handler):  # type: ignore[no-untyped-def]
            environ = active_handler.make_environ()
            request_input = environ["wsgi.input"]
            observed["request_input"] = request_input
            observed["request_body"] = request_input.read(len(b"request-body|"))

            drained = bytearray()
            while chunk := active_handler.rfile.read(10_000_000):
                drained.extend(chunk)
            observed["drained"] = bytes(drained)

        with (
            patch.object(WSGIRequestHandler, "make_environ", fake_make_environ),
            patch.object(WSGIRequestHandler, "run_wsgi", fake_run_wsgi),
        ):
            handler.run_wsgi()

        self.assertIs(observed["request_input"], raw_reader)
        self.assertEqual(observed["request_body"], b"request-body|")
        self.assertEqual(observed["drained"], b"unread-tail")
        self.assertIs(handler.rfile, raw_reader)
        self.assertLessEqual(
            max(raw_reader.read_sizes),
            MemoryEfficientWSGIRequestHandler.drain_read_size,
        )

    @patch("chatmock.cli.run_memory_efficient_server")
    @patch("chatmock.cli.create_app")
    def test_serve_uses_bounded_memory_efficient_server(
        self,
        create_app,
        run_server,
    ) -> None:  # type: ignore[no-untyped-def]
        app = create_app.return_value

        result = cmd_serve(
            host="127.0.0.1",
            port=8765,
            verbose=False,
            verbose_obfuscation=False,
            reasoning_effort="low",
            reasoning_summary="detailed",
            reasoning_compat="legacy",
            fast_mode=False,
            debug_model=None,
            expose_reasoning_models=False,
            default_web_search=True,
        )

        self.assertEqual(result, 0)
        run_server.assert_called_once_with(
            app,
            host="127.0.0.1",
            port=8765,
        )

    def test_bounded_server_uses_fixed_reusable_worker_pool(self) -> None:
        server = BoundedThreadPoolWSGIServer(
            "127.0.0.1",
            0,
            lambda environ, start_response: [],
            MemoryEfficientWSGIRequestHandler,
            max_workers=3,
        )
        try:
            self.assertEqual(server.max_request_workers, 3)
            self.assertEqual(server._request_executor._max_workers, 3)
            self.assertTrue(server.multithread)
        finally:
            server.server_close()

    def test_gui_server_uses_memory_efficient_request_handler(self) -> None:
        # PySide6 is intentionally an optional dependency. Compile only the
        # server function from the supported GUI entrypoint so this test
        # exercises its real implementation in headless core installs.
        gui_path = Path(__file__).parents[1] / "gui.py"
        gui_tree = ast.parse(gui_path.read_text(encoding="utf-8"), filename=str(gui_path))
        self.assertTrue(
            any(
                isinstance(node, ast.ImportFrom)
                and node.module == "chatmock.serving"
                and any(name.name == "run_memory_efficient_server" for name in node.names)
                for node in gui_tree.body
            )
        )
        run_server = next(
            node
            for node in gui_tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "run_server"
        )
        server_module = ast.fix_missing_locations(
            ast.Module(body=[run_server], type_ignores=[])
        )

        create_app = Mock()
        namespace = {
            "create_app": create_app,
            "run_memory_efficient_server": Mock(),
        }
        exec(compile(server_module, str(gui_path), "exec"), namespace)

        namespace["run_server"]("127.0.0.1", 8000)

        app = create_app.return_value
        namespace["run_memory_efficient_server"].assert_called_once_with(
            app,
            host="127.0.0.1",
            port=8000,
        )


if __name__ == "__main__":
    unittest.main()
