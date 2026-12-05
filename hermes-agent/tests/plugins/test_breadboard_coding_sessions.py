"""Codex and Claude Code sessions are reached through the Breadboard tool transport."""

import json
from pathlib import Path

import yaml

import plugins.breadboard as breadboard

TOOLS = ["coding_sessions_list", "coding_session_send", "coding_session_read", "coding_session_start"]


def _tool(name):
    return next(tool for tool in breadboard._TOOLS if tool[0] == name)


def test_coding_session_contracts_and_manifest():
    manifest = yaml.safe_load(Path(breadboard.__file__).with_name("plugin.yaml").read_text())
    for name in TOOLS:
        _name, route, kind, schema = _tool(name)
        assert route == "/api/hermes/tools/coding-sessions"
        assert kind == "coding_sessions"
        assert name in manifest["provides_tools"]
        assert schema["name"] == name
    assert _tool("coding_sessions_list")[3]["parameters"]["required"] == []
    send = _tool("coding_session_send")[3]["parameters"]
    assert send["required"] == ["session_id", "message"]
    assert send["properties"]["wait_seconds"]["maximum"] == 120
    start = _tool("coding_session_start")[3]["parameters"]
    assert start["required"] == ["product", "prompt"]
    assert start["properties"]["product"]["enum"] == ["codex", "claude_code"]
    assert _tool("coding_session_read")[3]["parameters"]["required"] == ["session_id"]


def test_coding_session_send_waits_long_enough_for_the_other_agent(monkeypatch):
    seen = {}

    class Response:
        status = 200

        def read(self, _limit):
            return json.dumps({"ok": True, "data": {"delivery": "steered", "reply": "RELAYED"}}).encode()

    class Connection:
        def __init__(self, _host, _port, timeout):
            seen["timeout"] = timeout

        def request(self, method, route, *, body, headers):
            seen.update(method=method, route=route, body=json.loads(body), headers=headers)

        def getresponse(self):
            return Response()

        def close(self):
            pass

    monkeypatch.setattr(breadboard, "HTTPConnection", Connection)
    monkeypatch.setenv("BREADBOARD_HERMES_TOOL_SECRET", "test-secret")
    name, route, kind, _schema = _tool("coding_session_send")
    args = {"session_id": "codex.01a23fc0-ecba-7293-afda-34a1025025e8", "message": "Rerun the tests.", "wait_seconds": 120}
    result = breadboard._call_breadboard(args, tool_name=name, route=route, route_kind=kind, task_id="session-1", tool_call_id="call-1")
    assert seen["timeout"] == 170, "the request outlasts the longest wait the tool allows"
    assert seen["route"] == route
    assert seen["body"] == {"action": name, "args": args}
    assert "RELAYED" in result
