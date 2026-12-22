"""Graceful shutdown of the headless server owned by Breadboard Runtime."""

import asyncio
import json
import logging
import os
import sys
import threading

_log = logging.getLogger(__name__)


def watch_runtime_stop(server):
    """Read one bounded native command without blocking the server's event loop."""
    if (os.environ.get("BREADBOARD_RUNTIME_V2_ACTIVE") != "true"
            or os.environ.get("HERMES_SERVE_HEADLESS") != "1"
            or sys.stdin is None or sys.stdin.isatty()):
        return None

    loop = asyncio.get_running_loop()
    control = None
    try:
        # Keep prompts and descendants away from the supervisor's pipe. An
        # unbuffered duplicate holds no Python I/O lock during interpreter exit.
        fd = sys.stdin.fileno()
        control = os.fdopen(os.dup(fd), "rb", buffering=0)
        with open(os.devnull, "rb") as empty:
            os.dup2(empty.fileno(), fd)

        def listen():
            try:
                with control:
                    line = control.readline(1025)
                if len(line) > 1024 or not line.endswith(b"\n"):
                    return
                command = json.loads(line)
            except (OSError, ValueError, RecursionError):
                return
            if (isinstance(command, dict) and command.keys() == {"type", "force"}
                    and command["type"] == "stop" and command["force"] is False):
                try:
                    # Use uvicorn's normal shutdown path, including lifespan
                    # cleanup. Never inject an exception into a running tool.
                    loop.call_soon_threadsafe(setattr, server, "should_exit", True)
                except RuntimeError:
                    pass  # The server already closed its event loop.

        reader = threading.Thread(target=listen, name="hermes-runtime-stop", daemon=True)
        reader.start()
        return reader
    except (OSError, RuntimeError, ValueError):
        if control is not None:
            control.close()
        _log.warning("Hermes could not open the Runtime shutdown pipe")
        return None
