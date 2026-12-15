"""Exercise every Breadboard registration without running any remote operations."""

import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from types import SimpleNamespace

import pytest
import yaml
from jsonschema import Draft202012Validator

from agent import tool_access_escalation
from plugins import breadboard
from tools.registry import ToolRegistry


@pytest.fixture
def registry(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("BREADBOARD_HOST_PATH_EXTENDED", "1")
    monkeypatch.setattr(tool_access_escalation, "_handler", None)
    tools = ToolRegistry()

    def register_tool(**entry):
        assert tools.get_entry(entry["name"]) is None
        assert entry["schema"]["name"] == entry["name"]
        tools.register(**entry)

    breadboard.register(SimpleNamespace(register_tool=register_tool))
    return tools


def test_manifest_matches_registered_breadboard_tools(registry):
    manifest = Path(breadboard.__file__).with_name("plugin.yaml")
    advertised = yaml.safe_load(manifest.read_text(encoding="utf-8"))["provides_tools"]
    assert sorted(advertised) == sorted(registry.get_tool_names_for_toolset("breadboard"))


def example(schema):
    if "const" in schema:
        return schema["const"]
    if "enum" in schema:
        return schema["enum"][0]
    if "anyOf" in schema:
        return example(schema["anyOf"][0])
    kind = schema.get("type")
    if kind == "object":
        return {key: example(schema["properties"][key]) for key in schema.get("required", [])}
    if kind == "array":
        return [example(schema["items"]) for _ in range(schema.get("minItems", 0))]
    if kind in {"integer", "number"}:
        return schema.get("minimum", 1)
    if kind == "boolean":
        return True
    return "a" * schema.get("minLength", 1)


def test_registered_handlers_round_trip_through_loopback(registry, monkeypatch):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers, body))
            result = {"receipt": len(requests)}
            if self.path == "/api/hermes/tools/image-search":
                result.update(display={"items": []}, itemsReturned=0)
            payload = json.dumps({"ok": True, "data": result}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    monkeypatch.setenv("BREADBOARD_HERMES_TOOL_SECRET", "test-token")
    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        monkeypatch.setenv("BREADBOARD_INTERNAL_URL", f"http://127.0.0.1:{server.server_port}")
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for index, name in enumerate(registry.get_all_tool_names(), 1):
                parameters = registry.get_schema(name)["parameters"]
                Draft202012Validator.check_schema(parameters)
                args = example(parameters)
                Draft202012Validator(parameters).validate(args)
                call_id = f"call-{index}"
                raw = registry.dispatch(name, args, task_id="test-session", tool_call_id=call_id)
                assert json.loads(raw).get("receipt") == index, (name, raw)
                path, headers, body = requests[-1]
                assert headers["Authorization"] == "Bearer test-token"
                assert headers["X-Agent-Session-ID"] == "test-session"
                assert headers["X-Agent-Runtime"] == "hermes"
                assert path.startswith("/api/hermes/tools/")
                route = path.rsplit("/", 1)[-1]
                if name == "terminal_execute_command":
                    assert body == args
                elif name == "mcp_call":
                    assert body == {**args, "toolCallId": call_id}
                elif route in {"plan", "worldmonitor", "calendar", "bambu"}:
                    assert body == {"tool": name, "args": args}, name
                elif route in {"office", "document", "watermarks"}:
                    assert body == {"tool": name, "args": args, "toolCallId": call_id}, name
                else:
                    assert body["args"] == args, name
                    assert body.get("tool", body.get("action")) == name, name
                if name == "bambu_print_prepare":
                    assert path == "/api/hermes/tools/bambu"
                if route in {"artifacts", "gadget", "image-to-3d", "manim", "to-markdown", "video"}:
                    assert body.get("toolCallId") == call_id, name
        finally:
            server.shutdown()
            thread.join(timeout=5)
