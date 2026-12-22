import os
import stat
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import Mock, patch

# The bundled interpreter can ignore cwd. Load this checkout explicitly.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from chatmock import serving

port_file = Path(sys.argv[1])


class Server(serving.BoundedThreadPoolWSGIServer):
    def serve_forever(self):
        assert not stat.S_ISFIFO(os.fstat(0).st_mode), "service children would inherit the Runtime control pipe"
        subprocess.run([sys.executable, "-c", "import os; assert os.read(0, 1) == b''"], check=True, timeout=10)
        port_file.write_text(str(self.server_port))
        super().serve_forever()

    def server_close(self):
        if port_file.exists():
            port_file.with_suffix(".closing").touch()
        super().server_close()


def app(environ, start_response):
    if environ["PATH_INFO"] == "/upload":
        port_file.with_suffix(".reading").touch()
        try:
            body = environ["wsgi.input"].read(int(environ["CONTENT_LENGTH"]))
        except ConnectionAbortedError:
            body = b""
        if body == b"abcd":
            port_file.with_suffix(".received").touch()
    start_response("200 OK", [("Content-Length", "2")])
    if environ["PATH_INFO"] == "/incomplete":
        port_file.with_suffix(".unexpected").touch()
    if environ["PATH_INFO"] == "/drain":
        return pending_response()
    return [b"ok"]


def pending_response():
    yield b"a"
    deadline = time.monotonic() + 8
    while not port_file.with_suffix(".resume").exists():
        if time.monotonic() >= deadline:
            raise TimeoutError("Test did not resume the pending response")
        time.sleep(0.01)
    yield b"b"


if __name__ == "__main__":
    with patch.object(serving, "BoundedThreadPoolWSGIServer", Server), patch.object(serving, "TempCleanupWorker", Mock):
        serving.run_memory_efficient_server(app, host="127.0.0.1", port=0, max_workers=2)
