"""Print the tool schemas a Breadboard Hermes session sends, as JSON on stdout.

Run with the hermes-agent venv and cwd=hermes-agent. Read-only: registers the
Breadboard plugin in-process and assembles the visible list the same way the
agent loop does with Breadboard's tool_search config (scripts/start-hermes.mjs).
"""
import json
import sys
from types import SimpleNamespace

from tools.registry import registry
from plugins.breadboard import register

register(SimpleNamespace(register_tool=registry.register, register_middleware=lambda *a, **k: None,
                         register_hook=lambda *a, **k: None))

from model_tools import get_tool_definitions  # noqa: E402
from tools.tool_search import ToolSearchConfig, assemble_tool_defs  # noqa: E402

args = json.load(sys.stdin)
everything = get_tool_definitions(enabled_toolsets=args["toolsets"], quiet_mode=True,
                                  skip_tool_search_assembly=True)
config = ToolSearchConfig.from_raw({"enabled": "on", "always_visible": args["alwaysVisible"]})
assembly = assemble_tool_defs(everything, context_length=args.get("contextLength") or 256_000, config=config)


def size(defs):
    return len(json.dumps(defs, ensure_ascii=False, separators=(",", ":")))


visible = assembly.tool_defs
largest = sorted(((size([d]), d["function"]["name"]) for d in visible), reverse=True)[:15]
json.dump({
    "allCount": len(everything),
    "allChars": size(everything),
    "visibleCount": len(visible),
    "visibleChars": size(visible),
    "deferredCount": assembly.deferred_count,
    "largestVisible": [{"name": n, "chars": c} for c, n in largest],
    "visibleTools": visible,
}, sys.stdout)
