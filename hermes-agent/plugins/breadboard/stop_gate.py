"""Codex-style Stop hook for Breadboard chats.

When the root agent is about to end its turn with a text answer, ask the
dashboard whether the request is actually done. If it is not, the hook blocks
the stop and Hermes continues the SAME turn with the reason as a prompt, the
way Codex runs its Stop hooks (codex-rs core/src/session/turn.rs). Before this,
Breadboard judged the answer after the turn had ended and started a separate
recovery turn, which showed as several replies to one message.

Fails open: any error, timeout or unexpected reply lets the turn finish.
"""

from __future__ import annotations

import json
import os
from http.client import HTTPConnection
from typing import Any, Callable

ROUTE = "/api/hermes/tools/completion-check"
TIMEOUT_SECONDS = 75.0
_SYNTHETIC_FLAGS = (
    "_todo_snapshot_synthetic",
    "_empty_recovery_synthetic",
    "_verification_stop_synthetic",
    "_pre_verify_synthetic",
    "_narrated_intent_synthetic",
    "_kanban_stop_synthetic",
)


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(part.get("text") or "")
            for part in content
            if isinstance(part, dict) and part.get("type") in (None, "text", "input_text")
        )
    return ""


def _real_user(message: Any) -> bool:
    return (
        isinstance(message, dict)
        and message.get("role") == "user"
        and not any(message.get(flag) for flag in _SYNTHETIC_FLAGS)
        and bool(_text(message.get("content")).strip())
        and not _text(message.get("content")).lstrip().startswith(_COMPACTION_PREFIX)
    )


# Breadboard puts skill, tool and mode guidance before what the person typed
# and marks where their words start (dashboard lib/hermes/commands.ts). The
# check must judge the answer against those words: a /bullshit-detector turn
# sent 43k characters of skill text first, so the first 6,000 characters held
# no request at all, the check asked for a fact-check report, and a finished
# essay was blocked into seven more minutes of work (2026-12-07, 14:42).
_USER_REQUEST_MARKER = "[User request]\n"
_COMPACTION_PREFIX = "[CONTEXT COMPACTION"


def own_words(text: str) -> str:
    """The person's own words in a user message, without Breadboard's guidance."""
    index = text.rfind(_USER_REQUEST_MARKER)
    return (text[index + len(_USER_REQUEST_MARKER):] if index >= 0 else text).strip()


def _tool_failed(content: str) -> bool:
    try:
        value = json.loads(content)
    except (TypeError, ValueError):
        return content.lstrip().lower().startswith("error")
    if not isinstance(value, dict):
        return False
    code = value.get("exit_code")
    return value.get("success") is False or bool(value.get("error")) or (isinstance(code, int) and code != 0)


def _operation(arguments: Any) -> str:
    try:
        value = json.loads(arguments) if isinstance(arguments, str) else arguments
    except (TypeError, ValueError):
        value = arguments
    if isinstance(value, dict):
        value = value.get("command") or value.get("action") or value.get("path") or value
    if not value:
        return ""
    text = " ".join(str(value if not isinstance(value, dict) else json.dumps(value, ensure_ascii=False)).split())
    return text[:240]


def _evidence(content: str) -> str:
    """Start and end of a tool's output: results (a retry that worked, a saved
    file) usually come last, so the start alone misleads the check."""
    text = " ".join(content.split())
    return text if len(text) <= 420 else f"{text[:120]} … {text[-280:]}"


def turn_summary(messages: list[Any]) -> dict[str, Any] | None:
    """The current request, up to four earlier user messages and this turn's tools."""
    last = next((i for i in range(len(messages) - 1, -1, -1) if _real_user(messages[i])), None)
    if last is None:
        return None
    earlier = [own_words(_text(m.get("content")))[:600] for m in messages[:last] if _real_user(m)][-4:]
    names: dict[str, str] = {}
    operations: dict[str, str] = {}
    tools: list[dict[str, Any]] = []
    for message in messages[last + 1:]:
        if not isinstance(message, dict):
            continue
        for call in message.get("tool_calls") or []:
            function = call.get("function") if isinstance(call, dict) else None
            if isinstance(function, dict) and call.get("id"):
                names[str(call["id"])] = str(function.get("name") or "")
                operations[str(call["id"])] = _operation(function.get("arguments"))
        if message.get("role") == "tool":
            content = _text(message.get("content"))
            failed = _tool_failed(content)
            call_id = str(message.get("tool_call_id") or "")
            tools.append({
                "toolName": names.get(call_id, message.get("name") or "tool"),
                # What the call did (its command or arguments), so the check
                # can tell which step each output belongs to.
                **({"operation": operations[call_id]} if operations.get(call_id) else {}),
                "success": not failed,
                # The start of the output is the evidence the check judges by.
                **({"failure": {"message": content[:200]}} if failed else {"summary": _evidence(content)}),
            })
    return {
        "request": own_words(_text(messages[last].get("content")))[:6000],
        "earlier": earlier,
        "tools": tools[-40:],
    }


def make_stop_gate(
    connection_target: Callable[[], tuple[str, int]],
    session_identity: Callable[[str], tuple[str, str | None]],
    tool_headers: Callable[..., dict[str, str]],
) -> Callable[..., dict[str, str] | None]:
    def stop_gate(*, task_id: str = "", final_response: str = "", messages: Any = None,
                  attempt: int = 0, **_: Any) -> dict[str, str] | None:
        try:
            durable, subagent = session_identity(str(task_id or "").strip())
            secret = os.environ.get("BREADBOARD_HERMES_TOOL_SECRET", "").strip()
            # Helper agents report to their parent; the parent's turn is checked.
            if not durable or subagent or not secret or not (final_response or "").strip():
                return None
            summary = turn_summary(list(messages or []))
            if summary is None:
                return None
            body = json.dumps({**summary, "answer": final_response, "attempt": attempt},
                              ensure_ascii=False).encode("utf-8")
            host, port = connection_target()
            connection = HTTPConnection(host, port, timeout=TIMEOUT_SECONDS)
            try:
                connection.request("POST", ROUTE, body=body, headers=tool_headers(secret, durable))
                response = connection.getresponse()
                raw = response.read(64_000)
                if response.status != 200:
                    return None
            finally:
                connection.close()
            value = json.loads(raw.decode("utf-8"))
            reason = value.get("reason") if isinstance(value, dict) else None
            if isinstance(value, dict) and value.get("decision") == "block" and isinstance(reason, str) and reason.strip():
                return {"decision": "block", "reason": reason.strip()}
        except Exception:
            return None
        return None

    return stop_gate
