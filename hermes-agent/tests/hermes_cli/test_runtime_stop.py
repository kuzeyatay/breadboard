"""Exercise the headless server's one-way supervisor control channel."""

import asyncio
import io
import os
import sys

import pytest

from hermes_cli.runtime_stop import watch_runtime_stop


@pytest.mark.parametrize(
    ("record", "requested"),
    [
        (b'{"type":"stop","force":false}\n', True),
        (b'{"type":"stop","force":false}', False),
        (b'{"type":"stop","force":true}\n', False),
        (b'{"type":"stop","force":0}\n', False),
        (b'{"type":"stop","force":false,"id":1}\n', False),
        (b" " * 1024 + b"\n", False),
        (b"invalid\n", False),
        (b"", False),
    ],
)
def test_shutdown_requires_one_complete_native_record(monkeypatch, record, requested):
    monkeypatch.setenv("BREADBOARD_RUNTIME_V2_ACTIVE", "true")
    monkeypatch.setenv("HERMES_SERVE_HEADLESS", "1")
    delivered = asyncio.Event()

    class Server:
        @property
        def should_exit(self):
            return delivered.is_set()

        @should_exit.setter
        def should_exit(self, requested):
            if requested:
                delivered.set()

    server = Server()
    read_fd, write_fd = os.pipe()

    async def exercise():
        with os.fdopen(read_fd, "rb") as source, os.fdopen(write_fd, "wb", buffering=0) as writer:
            monkeypatch.setattr(sys, "stdin", source)
            reader = watch_runtime_stop(server)
            assert reader is not None
            assert source.read(1) == b""  # prompts cannot steal the command
            writer.write(record[:8])
            writer.write(record[8:])
            if not requested:
                writer.close()
            await asyncio.to_thread(reader.join, 5)
            assert not reader.is_alive()
            # The reader posts to the loop. Its exit is not an acknowledgement
            # that the server thread has processed the callback yet.
            if requested:
                await asyncio.wait_for(delivered.wait(), 5)
            assert server.should_exit is requested

    asyncio.run(exercise())


def test_unmanaged_and_interactive_servers_leave_stdin_alone(monkeypatch):
    stream = io.StringIO("interactive")
    monkeypatch.setattr(sys, "stdin", stream)
    monkeypatch.delenv("BREADBOARD_RUNTIME_V2_ACTIVE", raising=False)
    monkeypatch.setenv("HERMES_SERVE_HEADLESS", "1")
    assert watch_runtime_stop(None) is None
    monkeypatch.setenv("BREADBOARD_RUNTIME_V2_ACTIVE", "true")
    monkeypatch.setenv("HERMES_SERVE_HEADLESS", "0")
    assert watch_runtime_stop(None) is None
    assert stream.read() == "interactive"
