"""MCP server that shows Breadboard's functions to the Claude Code CLI as real tools.

Started by the CLI itself (stdio transport) for one model call. It serves the
function list ChatMock wrote to a JSON file and nothing else: it never runs a
function. The Hermes agent loop runs them, so when the model calls one ChatMock
reads the call from the CLI's output and stops the CLI (see ``claude_code``).

A call that reaches this server is therefore held open rather than answered:
an immediate reply would let the CLI send the conversation to the model again
before ChatMock had stopped it, and that second request is billed. Only if
nobody stops the CLI within the hold time does the call get a fixed reply
saying the function is run elsewhere.

Live sessions: when ChatMock keeps the CLI paused across Hermes's tool steps
(``live.json`` sits beside the tool list), a call is answered with the real result
instead. ChatMock writes ``results-<step>.json`` into the same directory once Hermes
has run the functions, and the held call returns it, so the CLI carries on in
the same session with its thinking and prompt cache intact. If no results
arrive within the hold time the call gets the fixed reply as before.

Standard library only, and no imports from the rest of ChatMock: it runs as a
bare script under whatever Python started ChatMock.

    python claude_tools_mcp.py <tools.json> [hold-seconds]
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

SERVER_NAME = "breadboard"
PROTOCOL_VERSION = "2024-11-05"
HOLD_SECONDS = 60
LIVE_MARKER = "live.json"
HANDED_OVER = (
    "This function is run by Breadboard, not here. The request has been handed "
    "over; end your turn now without calling anything else."
)


def load_tools(path: str) -> List[Dict[str, Any]]:
    with open(path, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    tools = []
    for entry in raw if isinstance(raw, list) else []:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
            continue
        schema = entry.get("parameters")
        if not isinstance(schema, dict):
            schema = {"type": "object", "properties": {}}
        elif schema.get("type") != "object":
            schema = {**schema, "type": "object"}
        tools.append(
            {
                "name": entry["name"],
                "description": str(entry.get("description") or ""),
                "inputSchema": schema,
            }
        )
    return tools


def call_key(name: Any, arguments: Any) -> str:
    """How a call is matched to its result. ``claude_code.live_call_key`` must agree."""
    return json.dumps(
        {"name": name, "arguments": arguments if isinstance(arguments, dict) else {}},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )


class LiveResults:
    """Results ChatMock hands over for a live session, one file per tool step."""

    POLL_SECONDS = 0.1

    def __init__(self, directory: str) -> None:
        self.directory = Path(directory)
        self.step = 1
        self.pending: List[Dict[str, Any]] = []

    def _take(self, name: Any, key: str) -> Optional[str]:
        for match in (
            lambda entry: entry.get("key") == key,
            lambda entry: entry.get("name") == name,
        ):
            for index, entry in enumerate(self.pending):
                if match(entry):
                    del self.pending[index]
                    return str(entry.get("content") or "")
        return None

    def result(self, name: Any, arguments: Any, hold_seconds: float) -> Optional[str]:
        key = call_key(name, arguments)
        found = self._take(name, key)
        if found is not None:
            return found
        # Whatever is left of the previous step belongs to no call now.
        self.pending = []
        path = self.directory / f"results-{self.step}.json"
        deadline = time.monotonic() + max(0.0, hold_seconds)
        while True:
            try:
                entries = json.loads(path.read_text(encoding="utf-8"))
                break
            except (FileNotFoundError, PermissionError):
                # On Windows the replacement can be visible before the writer
                # releases its handle. Do not consume a step until readable.
                if time.monotonic() >= deadline:
                    return None
                time.sleep(self.POLL_SECONDS)
            except (OSError, ValueError):
                entries = []
                break
        self.step += 1
        self.pending = [entry for entry in entries if isinstance(entry, dict)] if isinstance(entries, list) else []
        found = self._take(name, key)
        if found is None and self.pending:
            # Arguments the CLI re-serialised differently: answer in order.
            found = str(self.pending.pop(0).get("content") or "")
        return found


def handle(
    message: Dict[str, Any],
    tools: List[Dict[str, Any]],
    hold_seconds: float = HOLD_SECONDS,
    live: Optional[LiveResults] = None,
) -> Optional[Dict[str, Any]]:
    """The reply to one JSON-RPC message, or None for a notification."""
    method = message.get("method")
    if "id" not in message:
        return None
    reply: Dict[str, Any] = {"jsonrpc": "2.0", "id": message["id"]}
    if method == "initialize":
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        reply["result"] = {
            "protocolVersion": params.get("protocolVersion") or PROTOCOL_VERSION,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": "1"},
        }
    elif method == "tools/list":
        reply["result"] = {"tools": tools}
    elif method == "tools/call":
        if live is not None:
            params = message.get("params") if isinstance(message.get("params"), dict) else {}
            text = live.result(params.get("name"), params.get("arguments"), hold_seconds)
            if text is not None:
                reply["result"] = {"content": [{"type": "text", "text": text}], "isError": False}
                return reply
        else:
            time.sleep(max(0.0, hold_seconds))
        reply["result"] = {"content": [{"type": "text", "text": HANDED_OVER}], "isError": False}
    elif method == "ping":
        reply["result"] = {}
    else:
        reply["error"] = {"code": -32601, "message": f"Method not found: {method}"}
    return reply


def main(argv: List[str]) -> int:
    if len(argv) not in (2, 3):
        sys.stderr.write("usage: claude_tools_mcp.py <tools.json> [hold-seconds]\n")
        return 2
    tools = load_tools(argv[1])
    hold_seconds = float(argv[2]) if len(argv) == 3 else HOLD_SECONDS
    live = None
    marker = Path(argv[1]).with_name(LIVE_MARKER)
    if marker.is_file():
        try:
            settings = json.loads(marker.read_text(encoding="utf-8"))
            hold_seconds = float(settings.get("hold_seconds") or hold_seconds)
        except (OSError, ValueError, AttributeError, TypeError):
            pass
        live = LiveResults(str(marker.parent))
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if not isinstance(message, dict):
            continue
        reply = handle(message, tools, hold_seconds, live)
        if reply is not None:
            stdout.write(json.dumps(reply, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")
            stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
