"""Breadboard's tools as a stdio MCP server, for a Claude Code run.

Claude Code owns its own loop, so it reaches Breadboard the way any MCP client
does. Every call goes through the same ``_call_breadboard`` broker Hermes uses,
under the launching chat's runtime session (``BREADBOARD_MCP_SESSION_ID``), so
the dashboard applies the same tool allowlist, garden scope and permission
decisions it applies to Hermes.

Run with: python -m plugins.breadboard.claude_code_mcp
Needs: BREADBOARD_MCP_SESSION_ID, BREADBOARD_HERMES_TOOL_SECRET,
       BREADBOARD_INTERNAL_URL (all set by the dashboard's run manager).
"""

from __future__ import annotations

import json
import logging
import os
import sys
from typing import Any, Callable

logger = logging.getLogger(__name__)

ToolResult = str | dict[str, Any]
ToolHandler = Callable[..., ToolResult]


class _Collector:
    """Stands in for the Hermes plugin context and keeps only the tools."""

    def __init__(self) -> None:
        self.tools: list[tuple[str, dict, ToolHandler, Callable[[], bool] | None]] = []

    def register_tool(self, *, name: str, schema: dict, handler: ToolHandler,
                      check_fn: Callable[[], bool] | None = None, **_: Any) -> None:
        self.tools.append((name, schema, handler, check_fn))


def breadboard_tools() -> list[tuple[str, dict, ToolHandler]]:
    """The Breadboard plugin's tools that are available on this machine."""
    from plugins import breadboard

    collector = _Collector()
    breadboard.register(collector)
    available = []
    for name, schema, handler, check_fn in collector.tools:
        try:
            if check_fn is not None and not check_fn():
                continue
        except Exception:  # an unavailable optional tool is just left out
            continue
        available.append((name, schema, handler))
    return available


def call_tool(handler: ToolHandler, arguments: dict[str, Any], session_id: str) -> ToolResult:
    try:
        return handler({k: v for k, v in (arguments or {}).items() if v is not None}, task_id=session_id)
    except Exception as exc:
        logger.exception("Breadboard tool failed")
        return json.dumps({"error": str(exc)})


def build_server(session_id: str):
    import anyio
    import mcp.types as types
    from mcp.server.lowlevel import Server

    tools = {name: (schema, handler) for name, schema, handler in breadboard_tools()}
    server = Server("breadboard")

    @server.list_tools()
    async def list_tools() -> list[types.Tool]:
        return [
            types.Tool(name=name, description=schema.get("description") or name,
                       inputSchema=schema.get("parameters") or {"type": "object", "properties": {}})
            for name, (schema, _) in tools.items()
        ]

    @server.call_tool()
    async def handle(name: str, arguments: dict[str, Any]) -> list[types.TextContent | types.ImageContent]:
        entry = tools.get(name)
        if entry is None:
            result = json.dumps({"error": f"Unknown Breadboard tool {name}."})
        else:
            result = await anyio.to_thread.run_sync(call_tool, entry[1], arguments, session_id)
        if isinstance(result, str):
            return [types.TextContent(type="text", text=result)]

        # The broker supplies native screenshots and source pages as JPEG data
        # URLs interleaved with captions. Keep bytes out of the model's text.
        blocks: list[types.TextContent | types.ImageContent] = []
        for part in result["content"]:
            if part["type"] == "text":
                blocks.append(types.TextContent(type="text", text=part["text"]))
            elif part["type"] == "image_url":
                url = part["image_url"]["url"]
                if not url.startswith("data:image/jpeg;base64,"):
                    return [types.TextContent(type="text", text=result["text_summary"])]
                blocks.append(types.ImageContent(type="image", mimeType="image/jpeg", data=url.split(",", 1)[1]))
        return blocks

    return server


def main() -> int:
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    session_id = os.environ.get("BREADBOARD_MCP_SESSION_ID", "").strip()
    if not session_id:
        print("BREADBOARD_MCP_SESSION_ID is not set.", file=sys.stderr)
        return 2

    import anyio
    from mcp.server.stdio import stdio_server

    server = build_server(session_id)

    async def run() -> None:
        async with stdio_server() as (read, write):
            await server.run(read, write, server.create_initialization_options())

    anyio.run(run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
