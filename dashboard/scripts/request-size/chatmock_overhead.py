"""Print what ChatMock adds to a Breadboard agent request, as JSON on stdout.

Run with the chatmock venv and cwd=chatmock. Use "system" for one request
or "systems" for a batch sharing the same tools. Reports the unslop directive (full and
compact) and the Claude Code route's system-prompt file built from the tools.
"""
import json
import sys

from chatmock.council import unslop
from chatmock.providers import claude_code

args = json.load(sys.stdin)
full = unslop.unslop_directive(compact=False) or ""
compact = unslop.unslop_directive(compact=True) or ""


def measure(system):
    messages = [{"role": "system", "content": system}, {"role": "user", "content": "Hello"}]
    payload = {"model": "chat", "messages": messages, "tools": args["tools"], "tool_choice": "auto"}
    applied = unslop.maybe_unslop_messages(messages, payload)
    tools = claude_code._function_tools(payload)
    return {
        "appliedSystem": applied[0]["content"],
        "unslopAddedChars": len(applied[0]["content"]) - len(system),
        "unslopFullChars": len(full),
        "unslopCompactChars": len(compact),
        "claudeCodeSystemFileChars": len(claude_code._system_prompt(payload, tools, 0)),
        "claudeCodeSchemaChars": len(json.dumps(claude_code._output_schema(payload, tools))),
    }


if "systems" in args:
    json.dump({"results": [measure(system) for system in args["systems"]]}, sys.stdout)
else:
    json.dump(measure(args["system"]), sys.stdout)
