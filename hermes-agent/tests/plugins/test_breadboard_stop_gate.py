"""Breadboard's Codex-style Stop hook (plugins/breadboard/stop_gate.py)."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from plugins.breadboard.stop_gate import make_stop_gate, turn_summary


def _history():
    return [
        {"role": "user", "content": "humanize every section with CleverHumanizer"},
        {"role": "assistant", "content": "done with section 1"},
        {"role": "user", "content": "paste the company context again"},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "function": {"name": "breadboard_use", "arguments": "{}"}},
            {"id": "c2", "function": {"name": "terminal_execute_command", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "c1", "content": json.dumps({"ok": True})},
        {"role": "tool", "tool_call_id": "c2", "content": json.dumps({"error": "Another Breadboard action is running"})},
        {"role": "user", "content": "[keep going]", "_pre_verify_synthetic": True},
    ]


def test_turn_summary_uses_the_last_real_user_message():
    summary = turn_summary(_history())
    assert summary["request"] == "paste the company context again"
    assert summary["earlier"] == ["humanize every section with CleverHumanizer"]
    assert summary["tools"][0] == {"toolName": "breadboard_use", "success": True, "summary": "{\"ok\": true}"}
    assert summary["tools"][1]["toolName"] == "terminal_execute_command"
    assert summary["tools"][1]["success"] is False
    assert "Another Breadboard action" in summary["tools"][1]["failure"]["message"]


def test_turn_summary_judges_the_persons_words_not_the_skill_guidance_before_them():
    skill = "[Reviewed skill guidance: bullshit-detector]\n" + "Fact-check every claim. " * 2000
    messages = [
        {"role": "user", "content": "[CONTEXT COMPACTION \u2014 REFERENCE ONLY] earlier turns"},
        {"role": "user", "content": f"{skill}\n\n[User request]\nwrite the essay"},
        {"role": "assistant", "content": "Here it is."},
        {"role": "user", "content": [
            {"type": "text", "text": f"{skill}\n\n[User request]\nadd the missing details to the essay"},
            {"type": "image_url", "image_url": {"url": "data:"}},
        ]},
    ]
    summary = turn_summary(messages)
    assert summary["request"] == "add the missing details to the essay"
    assert summary["earlier"] == ["write the essay"]


def test_turn_summary_records_the_command_and_a_nonzero_exit():
    messages = [
        {"role": "user", "content": "rewrite section 2"},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "function": {"name": "terminal", "arguments": json.dumps({"command": "python humanize2.py submit"})}}]},
        {"role": "tool", "tool_call_id": "c1", "content": json.dumps({"output": "ERROR 409: busy", "exit_code": 1, "error": None})},
    ]
    tool = turn_summary(messages)["tools"][0]
    assert tool["operation"] == "python humanize2.py submit"
    assert tool["success"] is False and "409" in tool["failure"]["message"]


def test_long_output_keeps_its_end():
    messages = [
        {"role": "user", "content": "do it"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "function": {"name": "terminal", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "start " + "x " * 600 + "RETRY WORKED: saved"},
    ]
    summary = turn_summary(messages)["tools"][0]["summary"]
    assert summary.startswith("start") and summary.endswith("RETRY WORKED: saved")


def test_turn_summary_without_a_user_message_is_none():
    assert turn_summary([{"role": "assistant", "content": "hi"}]) is None


class _Dashboard(BaseHTTPRequestHandler):
    reply: dict = {}
    status = 200
    seen: list = []

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        type(self).seen.append((self.path, dict(self.headers), body))
        data = json.dumps(type(self).reply).encode()
        self.send_response(type(self).status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a, **kw):
        pass


@pytest.fixture()
def dashboard(monkeypatch):
    monkeypatch.setenv("BREADBOARD_HERMES_TOOL_SECRET", "s3cret")
    _Dashboard.seen, _Dashboard.reply, _Dashboard.status = [], {}, 200
    srv = HTTPServer(("127.0.0.1", 0), _Dashboard)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv.server_address[1]
    srv.shutdown()


def _gate(port, subagent=None):
    return make_stop_gate(
        lambda: ("127.0.0.1", port),
        lambda task_id: (task_id, subagent),
        lambda secret, durable, sub=None: {"Authorization": f"Bearer {secret}", "X-Agent-Session-ID": durable,
                                           "Content-Type": "application/json"},
    )


def test_block_reply_blocks_the_stop(dashboard):
    _Dashboard.reply = {"decision": "block", "reason": "Still to do: run the humanizer."}
    result = _gate(dashboard)(task_id="sess-1", final_response="pasted it", messages=_history(), attempt=0)
    assert result == {"decision": "block", "reason": "Still to do: run the humanizer."}
    path, headers, body = _Dashboard.seen[0]
    assert path == "/api/hermes/tools/completion-check"
    assert headers["X-Agent-Session-ID"] == "sess-1"
    assert body["answer"] == "pasted it" and body["request"] == "paste the company context again"


@pytest.mark.parametrize("reply,status", [({}, 200), ({"decision": "block"}, 200),
                                          ({"decision": "block", "reason": "x"}, 500)])
def test_other_replies_let_the_turn_end(dashboard, reply, status):
    _Dashboard.reply, _Dashboard.status = reply, status
    assert _gate(dashboard)(task_id="s", final_response="a", messages=_history()) is None


def test_helper_agents_are_not_checked(dashboard):
    _Dashboard.reply = {"decision": "block", "reason": "x"}
    assert _gate(dashboard, subagent="sa-1")(task_id="s", final_response="a", messages=_history()) is None
    assert _Dashboard.seen == []


def test_unreachable_dashboard_fails_open(monkeypatch):
    monkeypatch.setenv("BREADBOARD_HERMES_TOOL_SECRET", "s3cret")
    assert _gate(1)(task_id="s", final_response="a", messages=_history()) is None
