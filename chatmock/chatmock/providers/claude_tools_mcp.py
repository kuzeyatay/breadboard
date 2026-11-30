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

Standard library only, and no imports from the rest of ChatMock: it runs as a
bare script under whatever Python started ChatMock.

    python claude_tools_mcp.py <tools.json> [hold-seconds]
"""
from __future__ import annotations

import json
import sys
import time
from typing import Any, Dict, List, Optional

SERVER_NAME = "breadboard"
PROTOCOL_VERSION = "2024-11-05"
HOLD_SECONDS = 60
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


def handle(
    message: Dict[str, Any], tools: List[Dict[str, Any]], hold_seconds: float = HOLD_SECONDS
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
        reply = handle(message, tools, hold_seconds)
        if reply is not None:
            stdout.write(json.dumps(reply, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")
            stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
