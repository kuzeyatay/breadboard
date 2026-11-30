"""An interrupt must cut the connection of a request sent through a mounted transport.

The client Hermes builds mounts plain transports for ``http://`` and
``https://``; httpx sends every request through the matching mount. The
socket sweep used to look only at the client's default transport, which then
never holds a connection, so an interrupt shut nothing down
(``tcp_force_closed=0``) and the provider went on generating after Stop.

This drives a real streaming request against a local server and checks the
behavior: the sweep finds the socket, the reader unblocks, and the server
sees the caller hang up.
"""

from __future__ import annotations

import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
from openai import OpenAI

from agent.agent_runtime_helpers import force_close_tcp_sockets


class _SlowStream(BaseHTTPRequestHandler):
    """Sends one chunk, then waits until the caller hangs up."""

    hung_up = threading.Event()
    first_chunk_sent = threading.Event()

    def do_POST(self):  # noqa: N802 - http.server API
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunk = (
            b'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m",'
            b'"choices":[{"index":0,"delta":{"role":"assistant","content":"thinking"},"finish_reason":null}]}\n\n'
        )
        self.wfile.write(chunk)
        self.wfile.flush()
        type(self).first_chunk_sent.set()
        self.connection.settimeout(0.2)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            try:
                if self.connection.recv(1, socket.MSG_PEEK) == b"":
                    type(self).hung_up.set()
                    return
            except socket.timeout:
                continue
            except OSError:
                type(self).hung_up.set()
                return

    def log_message(self, *args):
        pass


@pytest.fixture()
def slow_server():
    _SlowStream.hung_up = threading.Event()
    _SlowStream.first_chunk_sent = threading.Event()
    server = ThreadingHTTPServer(("127.0.0.1", 0), _SlowStream)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/v1"
    finally:
        server.shutdown()
        server.server_close()


def _mounted_client(base_url: str) -> OpenAI:
    # The same shape as AIAgent's keepalive client when no proxy applies.
    http_client = httpx.Client(
        timeout=httpx.Timeout(connect=15.0, read=None, write=15.0, pool=10.0),
        mounts={"http://": httpx.HTTPTransport(), "https://": httpx.HTTPTransport()},
    )
    return OpenAI(base_url=base_url, api_key="test", http_client=http_client, max_retries=0)


def test_interrupt_sweep_reaches_a_request_on_a_mounted_transport(slow_server):
    client = _mounted_client(slow_server)
    reader_done = threading.Event()
    seen: list[str] = []

    def read_stream():
        try:
            stream = client.chat.completions.create(
                model="m", messages=[{"role": "user", "content": "hi"}], stream=True
            )
            for chunk in stream:
                seen.append(chunk.choices[0].delta.content or "")
        except Exception:
            pass
        finally:
            reader_done.set()

    worker = threading.Thread(target=read_stream, daemon=True)
    worker.start()
    assert _SlowStream.first_chunk_sent.wait(10)
    time.sleep(0.2)  # the reader is now blocked waiting for the next chunk
    assert not reader_done.is_set()

    shut_down = force_close_tcp_sockets(client)

    assert shut_down >= 1
    # The blocked reader unwinds, and the provider side sees the hang-up.
    assert reader_done.wait(5)
    assert _SlowStream.hung_up.wait(5)
    assert seen == ["thinking"]
    client.close()


def test_a_client_without_mounts_is_still_swept(slow_server):
    client = OpenAI(
        base_url=slow_server, api_key="test", max_retries=0,
        http_client=httpx.Client(timeout=httpx.Timeout(connect=15.0, read=None, write=15.0, pool=10.0)),
    )
    reader_done = threading.Event()

    def read_stream():
        try:
            for _chunk in client.chat.completions.create(
                model="m", messages=[{"role": "user", "content": "hi"}], stream=True
            ):
                pass
        except Exception:
            pass
        finally:
            reader_done.set()

    threading.Thread(target=read_stream, daemon=True).start()
    assert _SlowStream.first_chunk_sent.wait(10)
    time.sleep(0.2)

    assert force_close_tcp_sockets(client) >= 1
    assert reader_done.wait(5)
    assert _SlowStream.hung_up.wait(5)
    client.close()
