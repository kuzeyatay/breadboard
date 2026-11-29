"""Print what ChatMock adds to a Breadboard agent request, as JSON on stdout.

Run with the chatmock venv and cwd=chatmock. Input (stdin): {"system": str,
"tools": [...]} for one agent call. Reports the unslop directive (full and
compact) and the Claude Code route's system-prompt file built from the tools.
"""
import json
import sys

from chatmock.council import unslop
from chatmock.providers import claude_code

args = json.load(sys.stdin)
messages = [{"role": "system", "content": args["system"]}, {"role": "user", "content": "Hello"}]
payload = {"model": "chat", "messages": messages, "tools": args["tools"], "tool_choice": "auto"}

applied = unslop.maybe_unslop_messages(messages, payload)
added = len(applied[0]["content"]) - len(messages[0]["content"])
full = unslop.unslop_directive(compact=False) or ""
compact = unslop.unslop_directive(compact=True) or ""

tools = claude_code._function_tools(payload)
cc_system = claude_code._system_prompt(payload, tools, 0)

json.dump({
    "unslopAddedChars": added,
    "unslopFullChars": len(full),
    "unslopCompactChars": len(compact),
    "claudeCodeSystemFileChars": len(cc_system),
    "claudeCodeSchemaChars": len(json.dumps(claude_code._output_schema(payload, tools))),
}, sys.stdout)
