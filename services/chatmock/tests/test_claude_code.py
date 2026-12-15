from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from chatmock.providers import claude_code, claude_profiles, dispatch, openai_compatible, pxpipe
from chatmock.providers.catalog import provider_spec
from chatmock.providers.registry import resolve_model
from chatmock.providers.store import ResolvedCredentials
from chatmock.providers.types import ProviderError

_module_patches: list = []


def setUpModule():
    # Learned system splits go to a throwaway file, never ChatMock's real home.
    directory = tempfile.mkdtemp(prefix="claude-code-splits-")
    _module_patches.append(patch.object(claude_code, "_split_path", return_value=Path(directory) / "splits.json"))
    _module_patches.append(patch.object(claude_code, "_split_state", None))
    for active in _module_patches:
        active.start()


def tearDownModule():
    while _module_patches:
        _module_patches.pop().stop()


class RequestUsageTests(unittest.TestCase):
    """A call that needed several model requests still reports the chat at its real size."""

    @staticmethod
    def _events(*requests):
        events = []
        for start, final in requests:
            events.append({"type": "message_start", "message": {"usage": start}})
            events.append({"type": "content_block_start", "content_block": {"type": "text"}})
            events.append({"type": "message_delta", "usage": final})
        return events

    def _two_requests(self):
        seen = []
        for event in self._events(
            ({"input_tokens": 2, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 50_000, "output_tokens": 3},
             {"input_tokens": 2, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 50_000, "output_tokens": 9_000,
              "output_tokens_details": {"thinking_tokens": 7_000}}),
            ({"input_tokens": 2, "cache_read_input_tokens": 50_000, "cache_creation_input_tokens": 9_100, "output_tokens": 3},
             {"input_tokens": 2, "cache_read_input_tokens": 50_000, "cache_creation_input_tokens": 9_100, "output_tokens": 1_200,
              "output_tokens_details": {"thinking_tokens": 200}}),
        ):
            claude_code._note_request_usage(seen, event)
        return seen

    def test_each_model_request_is_kept_apart(self) -> None:
        seen = self._two_requests()
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0]["output_tokens"], 9_000)
        self.assertEqual(seen[1]["cache_read_input_tokens"], 50_000)
        claude_code._note_request_usage(seen, None)
        claude_code._note_request_usage([], {"type": "message_delta", "usage": {"output_tokens": 1}})
        self.assertEqual(len(seen), 2)

    def test_the_chat_is_sized_by_its_last_request_not_the_sum(self) -> None:
        body = _cli_body()
        # What the CLI's result frame says: both requests added together.
        body["usage"] = {"input_tokens": 4, "cache_read_input_tokens": 50_000,
                         "cache_creation_input_tokens": 59_100, "output_tokens": 10_200}
        self.assertEqual(claude_code._usage(body)["prompt_tokens"], 109_104)
        body["request_usage"] = self._two_requests()
        usage = claude_code._usage(body)
        # 59,102 is what the conversation holds; 109,104 would start a summary
        # of a chat that is half the size Hermes thinks it is.
        self.assertEqual(usage["prompt_tokens"], 59_102)
        self.assertEqual(usage["prompt_tokens_details"], {"cached_tokens": 50_000, "cache_write_tokens": 9_100})
        self.assertEqual(usage["completion_tokens"], 10_200)
        self.assertEqual(usage["completion_tokens_details"], {"reasoning_tokens": 7_200})
        self.assertEqual(usage["billed"], {
            "model_requests": 2, "prompt_tokens": 109_104,
            "cached_tokens": 50_000, "cache_write_tokens": 59_100,
        })

    def test_the_ledger_still_records_what_was_charged(self) -> None:
        from chatmock import usage_ledger

        body = _cli_body()
        body["request_usage"] = self._two_requests()
        tokens = usage_ledger.tokens_from_usage(claude_code._usage(body))
        self.assertEqual(tokens["input"], 109_104)
        self.assertEqual(tokens["cached"], 50_000)
        self.assertEqual(tokens["cacheWrite"], 59_100)
        self.assertEqual(tokens["output"], 10_200)
        self.assertEqual(tokens["total"], 119_304)
        self.assertEqual(tokens["modelRequests"], 2)

    def test_a_single_request_reports_as_before(self) -> None:
        usage = claude_code._usage(_cli_body())
        self.assertEqual(usage["prompt_tokens"], 23)
        self.assertNotIn("billed", usage)

    def test_a_stopped_native_call_reports_its_real_output(self) -> None:
        def cli(queue_lines):
            return "".join(json.dumps(line) + "\n" for line in queue_lines)

        script = cli([
            {"type": "stream_event", "event": {"type": "message_start", "message": {"usage": {
                "input_tokens": 2, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100, "output_tokens": 3}}}},
            {"type": "assistant", "message": {"id": "msg_1", "usage": {
                "input_tokens": 2, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100, "output_tokens": 3},
                "content": [{"type": "tool_use", "id": "tu_0", "name": "garden_list", "input": {}}]}},
            {"type": "stream_event", "event": {"type": "message_delta", "usage": {
                "input_tokens": 2, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100, "output_tokens": 640}}},
            {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_0",
                "content": "<tool_use_error>Error: No such tool available: garden_list</tool_use_error>"}]}},
        ])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fake_cli.py"
            path.write_text(
                "import sys, time\nsys.stdin.read()\nsys.stdout.write(" + repr(script) + ")\nsys.stdout.flush()\ntime.sleep(30)\n",
                encoding="utf-8",
            )
            started = time.monotonic()
            completed = claude_code._launch(
                [sys.executable, str(path)], input="{}\n", cwd=directory, env=os.environ.copy(),
                ceiling=60, native_functions=frozenset({"garden_list"}),
            )
        self.assertLess(time.monotonic() - started, 20)
        body = claude_code._parse_cli_result(completed.stdout, completed.stderr, completed.returncode, frozenset({"garden_list"}))
        body["request_usage"] = completed.requests
        usage = claude_code._usage(body)
        self.assertEqual(usage["prompt_tokens"], 1002)
        self.assertEqual(usage["completion_tokens"], 640)


class DraftedAnswerTests(unittest.TestCase):
    """A long answer written as text is used as is, not generated a second time."""

    ESSAY = "# Title" + chr(10) + chr(10) + ("A full paragraph of the finished essay. " * 60)

    def _events(self, text: str, then: str = "StructuredOutput"):
        return [
            {"type": "stream_event", "event": {"type": "message_start", "message": {"usage": {
                "input_tokens": 2, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100, "output_tokens": 3}}}},
            {"type": "stream_event", "event": {"type": "content_block_start", "content_block": {"type": "text"}}},
            {"type": "assistant", "message": {"id": "msg_1", "usage": {"input_tokens": 2},
                                              "content": [{"type": "text", "text": text}]}},
            {"type": "stream_event", "event": {"type": "content_block_start",
                                               "content_block": {"type": "tool_use", "name": then}}},
        ]

    def _watch(self, frames):
        watch = claude_code._DraftWatch()
        for frame in frames:
            if frame["type"] == "assistant":
                watch.note_assistant(frame)
            else:
                watch.note_event(frame["event"])
        return watch

    def test_a_long_text_followed_by_the_structured_block_is_the_answer(self) -> None:
        self.assertTrue(self._watch(self._events(self.ESSAY)).matched)

    def test_a_short_lead_in_is_never_taken_as_the_answer(self) -> None:
        self.assertFalse(self._watch(self._events("I will read both files first, then apply the palette.")).matched)

    def test_a_long_text_before_a_function_call_is_left_alone(self) -> None:
        self.assertFalse(self._watch(self._events(self.ESSAY, then="garden_search")).matched)

    def test_text_from_an_earlier_model_request_does_not_count(self) -> None:
        frames = self._events(self.ESSAY, then="garden_search")
        later = self._events("Short note.")
        later[2]["message"]["id"] = "msg_2"
        self.assertFalse(self._watch(frames + later).matched)

    def test_a_turn_that_ended_on_text_is_not_sent_again_to_be_restated(self) -> None:
        answer = "A complete answer in plain text. " * 20
        for stop_reason, text, expected in (
            ("end_turn", answer, True),
            ("tool_use", answer, False),
            ("end_turn", "I will look into it.", False),
        ):
            frames = self._events(text)[:3] + [
                {"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": stop_reason}}},
            ]
            self.assertEqual(self._watch(frames).matched, expected, (stop_reason, len(text)))

    def _fake_cli(self, directory: str) -> list:
        lines = "".join(json.dumps(frame) + chr(10) for frame in self._events(self.ESSAY))
        path = Path(directory) / "fake_cli.py"
        path.write_text(
            "import sys, time" + chr(10) + "sys.stdin.read()" + chr(10)
            + "sys.stdout.write(" + repr(lines) + ")" + chr(10)
            + "sys.stdout.flush()" + chr(10) + "time.sleep(30)" + chr(10),
            encoding="utf-8",
        )
        return [sys.executable, str(path)]

    def test_the_cli_is_stopped_and_the_text_returned(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            command = self._fake_cli(directory)
            started = time.monotonic()
            completed = claude_code._launch(
                command, input="{}", cwd=directory, env=os.environ.copy(), ceiling=60, accept_draft=True,
            )
            self.assertLess(time.monotonic() - started, 20)
            self.assertEqual(completed.drafted, self.ESSAY.strip())
            self.assertGreaterEqual(completed.requests[-1]["output_tokens"], len(self.ESSAY) // 4)

            with (
                patch.object(claude_code, "_claude_executable", return_value="claude"),
                patch.object(claude_code, "_launch", return_value=completed),
                patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS": "0"}),
            ):
                body = claude_code._run_cli(
                    {"messages": [{"role": "user", "content": "essay"}]}, "claude-opus-5-5", ceiling=60
                )
        completion = claude_code._completion(body, "claude-opus-5-5")
        self.assertEqual(completion["choices"][0]["message"]["content"], self.ESSAY.strip())
        self.assertEqual(completion["choices"][0]["finish_reason"], "stop")
        self.assertEqual(completion["usage"]["prompt_tokens"], 1002)

    def test_it_is_not_used_when_a_function_is_required_or_it_is_switched_off(self) -> None:
        seen = []

        def fake_launch(command, **kwargs):
            seen.append(kwargs["accept_draft"])
            return SimpleNamespace(
                returncode=0, stdout=json.dumps(_cli_body()), stderr="", requests=[], drafted=None
            )

        tools = [{"type": "function", "function": {"name": "garden_list", "parameters": {"type": "object"}}}]
        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_launch),
            patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS": "0"}),
        ):
            claude_code._run_cli({"messages": []}, "claude-opus-5-5")
            claude_code._run_cli({"messages": [], "tools": tools, "tool_choice": "required"}, "claude-opus-5-5")
            with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_ACCEPT_DRAFT": "0"}):
                claude_code._run_cli({"messages": []}, "claude-opus-5-5")
        self.assertEqual(seen, [True, False, False])


class NativeToolsTests(unittest.TestCase):
    """Breadboard's functions are real tools of the CLI session, served over MCP."""

    TOOLS = [
        {"type": "function", "function": {
            "name": "garden_list", "description": "List the gardens. " * 200,
            "parameters": {"type": "object", "properties": {"q": {"type": "string"}}}}},
        {"type": "function", "function": {"name": "terminal_execute_command", "description": "Run a command."}},
    ]
    PREFIX = claude_code._MCP_PREFIX

    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": directory}))
        os.environ.pop("CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS", None)

    @staticmethod
    def _result(text: str) -> str:
        return json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": text,
                           "usage": {"input_tokens": 5, "cache_read_input_tokens": 7,
                                     "cache_creation_input_tokens": 11, "output_tokens": 13}})

    def _run(self, payload, stdout=None, model="claude-opus-5-5"):
        seen = {}

        def fake_launch(command, **kwargs):
            seen["command"] = list(command)
            seen["kwargs"] = kwargs
            seen["env"] = kwargs["env"]
            option = lambda name: command[command.index(name) + 1] if name in command else None  # noqa: E731
            seen["system"] = Path(option("--system-prompt-file")).read_text(encoding="utf-8")
            config = option("--mcp-config")
            if config:
                seen["config"] = json.loads(Path(config).read_text(encoding="utf-8"))
                server = seen["config"]["mcpServers"]["breadboard"]
                seen["functions"] = json.loads(Path(server["args"][-1]).read_text(encoding="utf-8"))
            return SimpleNamespace(returncode=0, stdout=stdout or self._result("Plain answer."), stderr="",
                                   requests=[], drafted=None, reply=None)

        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_launch),
        ):
            body = claude_code._run_cli(payload, model)
        return body, seen

    def test_functions_are_offered_as_real_tools_not_as_prompt_text(self) -> None:
        body, seen = self._run({
            "messages": [{"role": "system", "content": "Be Bread."}, {"role": "user", "content": "Hi"}],
            "tools": self.TOOLS,
        })
        command = seen["command"]
        self.assertNotIn("--json-schema", command)
        self.assertIn("--strict-mcp-config", command)
        self.assertEqual(command[command.index("--allowedTools") + 1], "mcp__breadboard")
        server = seen["config"]["mcpServers"]["breadboard"]
        self.assertEqual(server["command"], sys.executable)
        self.assertTrue(Path(server["args"][-2]).is_file())
        # Every function, with its whole description, however long.
        self.assertEqual([f["name"] for f in seen["functions"]], ["garden_list", "terminal_execute_command"])
        self.assertEqual(seen["functions"][0]["description"], "List the gardens. " * 200)
        # The prompt no longer carries the function list, only how to use it.
        self.assertNotIn("AVAILABLE_FUNCTIONS", seen["system"])
        self.assertNotIn("List the gardens.", seen["system"])
        self.assertIn(self.PREFIX, seen["system"])
        self.assertIn("Be Bread.", seen["system"])
        self.assertEqual(seen["env"]["ENABLE_TOOL_SEARCH"], "false")
        self.assertTrue(seen["kwargs"]["hand_over"])
        self.assertFalse(seen["kwargs"]["accept_draft"])
        completion = claude_code._completion(body, "claude-opus-5-5")
        self.assertEqual(completion["choices"][0]["message"]["content"], "Plain answer.")
        self.assertEqual(completion["choices"][0]["finish_reason"], "stop")
        self.assertEqual(completion["usage"]["prompt_tokens"], 23)

    def _reply(self, *blocks, message_id="msg_1"):
        return json.dumps({"type": "assistant", "message": {
            "id": message_id, "usage": {"input_tokens": 2, "cache_read_input_tokens": 900},
            "content": list(blocks)}})

    def test_a_reply_that_calls_functions_comes_back_as_those_calls(self) -> None:
        stdout = "\n".join([
            json.dumps({"type": "system", "subtype": "init"}),
            self._reply({"type": "text", "text": "Reading both files first."}),
            self._reply({"type": "tool_use", "id": "tu_1", "name": self.PREFIX + "garden_list", "input": {"q": "a"}}),
            self._reply({"type": "tool_use", "id": "tu_2", "name": self.PREFIX + "terminal_execute_command",
                         "input": {"command": "ls"}}),
        ]) + "\n"
        body, _seen = self._run({"messages": [], "tools": self.TOOLS}, stdout=stdout)
        completion = claude_code._completion(body, "claude-opus-5-5")
        message = completion["choices"][0]["message"]
        self.assertEqual(message["content"], "Reading both files first.")
        self.assertEqual(
            [(c["function"]["name"], json.loads(c["function"]["arguments"])) for c in message["tool_calls"]],
            [("garden_list", {"q": "a"}), ("terminal_execute_command", {"command": "ls"})],
        )
        self.assertEqual(completion["choices"][0]["finish_reason"], "tool_calls")

    def test_only_the_last_reply_and_only_known_functions_count(self) -> None:
        functions = frozenset({"garden_list"})
        earlier = self._reply({"type": "tool_use", "id": "tu_0", "name": "Read", "input": {"file_path": "x.png"}},
                              message_id="msg_0")
        unknown = self._reply({"type": "tool_use", "id": "tu_1", "name": self.PREFIX + "delete_everything", "input": {}})
        self.assertIsNone(claude_code._handed_over_calls(earlier + "\n" + unknown + "\n", functions))
        known = self._reply({"type": "tool_use", "id": "tu_2", "name": self.PREFIX + "garden_list", "input": {}})
        body = claude_code._handed_over_calls(earlier + "\n" + known + "\n", functions)
        self.assertEqual(body["structured_output"]["tool_calls"], [{"name": "garden_list", "arguments": {}}])

    def test_no_functions_means_no_tool_server(self) -> None:
        for payload in ({"messages": []}, {"messages": [], "tools": self.TOOLS, "tool_choice": "none"}):
            _body, seen = self._run(payload)
            self.assertNotIn("--mcp-config", seen["command"])
            self.assertNotIn("--json-schema", seen["command"])
            self.assertFalse(seen["kwargs"]["hand_over"])
            self.assertIn("No functions are available", seen["system"])

    def test_a_required_function_keeps_the_structured_path(self) -> None:
        stdout = json.dumps(_cli_body(tool_calls=[{"name": "garden_list", "arguments": {}}]))
        for choice in ("required", {"type": "function", "function": {"name": "garden_list"}}):
            _body, seen = self._run({"messages": [], "tools": self.TOOLS, "tool_choice": choice}, stdout=stdout)
            self.assertIn("--json-schema", seen["command"])
            self.assertNotIn("--mcp-config", seen["command"])

    def test_the_switch_and_unusable_names_fall_back_to_the_structured_path(self) -> None:
        stdout = json.dumps(_cli_body())
        with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS": "0"}):
            _body, seen = self._run({"messages": [], "tools": self.TOOLS}, stdout=stdout)
        self.assertIn("--json-schema", seen["command"])
        odd = [{"type": "function", "function": {"name": "has space"}}]
        _body, seen = self._run({"messages": [], "tools": odd}, stdout=stdout)
        self.assertIn("--json-schema", seen["command"])
        long_name = [{"type": "function", "function": {"name": "x" * 60}}]
        _body, seen = self._run({"messages": [], "tools": long_name}, stdout=stdout)
        self.assertIn("--json-schema", seen["command"])

    def test_a_failed_call_is_still_reported(self) -> None:
        failed = json.dumps({"type": "result", "is_error": True, "result": "Not logged in. Run claude auth login"})
        with self.assertRaises(ProviderError) as caught:
            self._run({"messages": [], "tools": self.TOOLS}, stdout=failed)
        self.assertIn("not signed in", str(caught.exception))

    def _fake_cli(self, directory: str, frames: list) -> list:
        lines = "".join(json.dumps(frame) + chr(10) for frame in frames)
        path = Path(directory) / "fake_cli.py"
        path.write_text(
            "import sys, time" + chr(10) + "sys.stdin.read()" + chr(10)
            + "sys.stdout.write(" + repr(lines) + ")" + chr(10)
            + "sys.stdout.flush()" + chr(10) + "time.sleep(30)" + chr(10),
            encoding="utf-8",
        )
        return [sys.executable, str(path)]

    def _frames(self, tool_name: str) -> list:
        usage = {"input_tokens": 2, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100}
        return [
            {"type": "stream_event", "event": {"type": "message_start", "message": {"usage": {**usage, "output_tokens": 3}}}},
            {"type": "stream_event", "event": {"type": "content_block_delta",
                                               "delta": {"type": "text_delta", "text": "Reading first."}}},
            {"type": "stream_event", "event": {"type": "content_block_start", "index": 1, "content_block": {
                "type": "tool_use", "id": "tu_1", "name": tool_name, "input": {}}}},
            {"type": "stream_event", "event": {"type": "content_block_delta", "index": 1,
                                               "delta": {"type": "input_json_delta", "partial_json": '{"q": '}}},
            {"type": "stream_event", "event": {"type": "content_block_delta", "index": 1,
                                               "delta": {"type": "input_json_delta", "partial_json": '"a"}'}}},
            # The stop reason arrives before the CLI's own frame for the call:
            # the hand-over must not depend on that frame.
            {"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
                                               "usage": {**usage, "output_tokens": 240}}},
            json.loads(self._reply({"type": "tool_use", "id": "tu_1", "name": tool_name, "input": {"q": "a"}})),
        ]

    def test_the_cli_is_stopped_once_the_reply_with_the_calls_is_complete(self) -> None:
        heard = []
        with tempfile.TemporaryDirectory() as directory:
            started = time.monotonic()
            completed = claude_code._launch(
                self._fake_cli(directory, self._frames(self.PREFIX + "garden_list")),
                input="{}", cwd=directory, env=os.environ.copy(), ceiling=60,
                hand_over=True, on_text=heard.append,
            )
        self.assertLess(time.monotonic() - started, 20)
        self.assertEqual(heard, ["Reading first."])
        body = completed.reply.body(frozenset({"garden_list"}))
        body["request_usage"] = completed.requests
        self.assertEqual(body["structured_output"]["content"], "Reading first.")
        self.assertEqual(body["structured_output"]["tool_calls"], [{"name": "garden_list", "arguments": {"q": "a"}}])
        self.assertIsNone(completed.reply.body(frozenset({"something_else"})))
        usage = claude_code._usage(body)
        # Stopped after the model's own final count, so nothing is estimated.
        self.assertEqual((usage["prompt_tokens"], usage["completion_tokens"]), (1002, 240))

    def test_the_cli_keeps_running_while_it_only_reads_an_image(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(claude_code._CliStopped) as caught:
                claude_code._launch(
                    self._fake_cli(directory, self._frames("Read")),
                    input="{}", cwd=directory, env=os.environ.copy(), ceiling=3, hand_over=True,
                )
        self.assertEqual(caught.exception.kind, "ceiling")


class ToolServerTests(unittest.TestCase):
    """The MCP server lists Breadboard's functions and runs none of them."""

    FUNCTIONS = [
        {"name": "garden_list", "description": "List gardens.", "parameters": {"type": "object", "properties": {}}},
        {"name": "no_schema", "description": "", "parameters": None},
    ]

    def _serve(self, *requests):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "functions.json"
            path.write_text(json.dumps(self.FUNCTIONS), encoding="utf-8")
            completed = subprocess.run(
                [sys.executable, "-I", str(claude_code._MCP_SCRIPT), str(path), "0.2"],
                input="".join(json.dumps(request) + chr(10) for request in requests),
                capture_output=True, text=True, encoding="utf-8", timeout=30,
            )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return [json.loads(line) for line in completed.stdout.splitlines() if line.strip()]

    def test_it_speaks_enough_mcp_for_the_cli(self) -> None:
        replies = self._serve(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "garden_list", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 4, "method": "resources/list"},
        )
        # The notification gets no reply; every request gets exactly one.
        self.assertEqual([reply["id"] for reply in replies], [1, 2, 3, 4])
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertIn("tools", replies[0]["result"]["capabilities"])
        tools = replies[1]["result"]["tools"]
        self.assertEqual([tool["name"] for tool in tools], ["garden_list", "no_schema"])
        self.assertEqual(tools[1]["inputSchema"], {"type": "object", "properties": {}})
        # A call is acknowledged, never executed.
        self.assertIn("run by Breadboard", replies[2]["result"]["content"][0]["text"])
        self.assertEqual(replies[3]["error"]["code"], -32601)


_LIVE_FAKE_CLI = """
import json, os, pathlib, sys, time
def read():
    line = sys.stdin.readline()
    return json.loads(line) if line.strip() else None
first = read()
pathlib.Path("first-input.json").write_text(json.dumps(first))
def out(frame):
    sys.stdout.write(json.dumps(frame) + chr(10))
    sys.stdout.flush()
limited = os.environ.get("FAKE_CLI_LIMIT_AT_START")
if limited and not pathlib.Path("limited-once").exists():
    # This account is out of quota: it says so and, like the real CLI with
    # stdin open, waits for another message instead of exiting.
    pathlib.Path("limited-once").write_text("1")
    out({"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "resetsAt": int(limited)}})
    out({"type": "result", "is_error": True, "result": "Claude usage limit reached"})
    read()
    sys.exit(0)
usage = {"input_tokens": 2, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100}
pathlib.Path("seen-live-marker").write_text(str(pathlib.Path("live.json").is_file()))
step = 1
while True:
    out({"type": "stream_event", "event": {"type": "message_start", "message": {"usage": {**usage, "output_tokens": 3}}}})
    if step == 1:
        out({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {
            "type": "tool_use", "id": "tu_1", "name": "mcp__breadboard__garden_list", "input": {}}}})
        out({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0,
            "delta": {"type": "input_json_delta", "partial_json": '{"q": "a"}'}}})
        out({"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
            "usage": {**usage, "output_tokens": 50}}})
        out({"type": "assistant", "message": {"id": "msg_1", "content": [
            {"type": "tool_use", "id": "tu_1", "name": "mcp__breadboard__garden_list", "input": {"q": "a"}}]}})
        # What the tool server does in a live session: hold the call for its result.
        results = pathlib.Path("results-1.json")
        deadline = time.monotonic() + 10
        while True:
            try:
                content = json.loads(results.read_text())[0]["content"]
                break
            except (FileNotFoundError, PermissionError):
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)
        step = 2
        continue
    reset = os.environ.get("FAKE_CLI_LIMIT_RESET")
    if reset:
        # The account runs out partway through the turn.
        out({"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "resetsAt": int(reset)}})
        out({"type": "result", "is_error": True, "result": "Claude usage limit reached"})
        sys.exit(1)
    text = "Gardens: " + content
    out({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0,
        "delta": {"type": "text_delta", "text": text}}})
    out({"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
        "usage": {**usage, "output_tokens": 7}}})
    out({"type": "assistant", "message": {"id": "msg_2", "content": [{"type": "text", "text": text}]}})
    out({"type": "result", "subtype": "success", "is_error": False, "result": text})
    break
# Like the real CLI with stdin left open: wait for the next user message, and
# answer a model switch in place.
turn = 1
while True:
    frame = read()
    if frame is None:
        break
    if frame.get("type") == "control_request":
        request = frame["request"]
        pathlib.Path("model-switched").write_text(request.get("model", ""))
        out({"type": "control_response", "response": {"subtype": "success",
             "request_id": frame["request_id"], "response": {"model": request.get("model")}}})
        continue
    turn += 1
    pathlib.Path(f"turn-{turn}.json").write_text(json.dumps(frame))
    said = json.loads(frame["message"]["content"][-1]["text"])["content"]
    text = "You said: " + said
    out({"type": "stream_event", "event": {"type": "message_start", "message": {"usage": {**usage, "output_tokens": 1}}}})
    out({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0,
        "delta": {"type": "text_delta", "text": text}}})
    out({"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
        "usage": {**usage, "output_tokens": 4}}})
    out({"type": "assistant", "message": {"id": f"msg_t{turn}", "content": [{"type": "text", "text": text}]}})
    out({"type": "result", "subtype": "success", "is_error": False, "result": text})
"""


class LiveSessionTests(unittest.TestCase):
    """One CLI carries a Hermes turn across its tool steps instead of a fresh one per step."""

    TOOLS = NativeToolsTests.TOOLS

    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": directory}))
        for name in ("CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS", "CHATMOCK_CLAUDE_CODE_LIVE_SESSIONS"):
            os.environ.pop(name, None)
        self.script = Path(directory) / "fake_cli.py"
        self.script.write_text(_LIVE_FAKE_CLI, encoding="utf-8")
        self.launched = []
        self.cwds = []
        real_popen = subprocess.Popen

        self.cwd_existed = []
        self.envs = []

        def popen(command, **kwargs):
            self.launched.append(list(command))
            self.cwds.append(kwargs.get("cwd"))
            self.cwd_existed.append(os.path.isdir(kwargs.get("cwd") or ""))
            self.envs.append((kwargs.get("env") or {}).get("CLAUDE_CONFIG_DIR"))
            return real_popen([sys.executable, str(self.script)], **kwargs)

        self.enterContext(patch.object(claude_code, "_claude_executable", return_value="claude"))
        self.enterContext(patch.object(claude_code.subprocess, "Popen", side_effect=popen))
        self.addCleanup(self._close_all)

    @staticmethod
    def _close_all():
        with claude_code._live_lock:
            sessions = list(claude_code._live_sessions.values())
            claude_code._live_sessions.clear()
        for session in sessions:
            session.close()

    def _first_step(self):
        question = [{"role": "system", "content": "Be Bread."}, {"role": "user", "content": "List my gardens"}]
        body = claude_code._run_cli({"messages": question, "tools": self.TOOLS}, "claude-opus-5-5")
        completion = claude_code._completion(body, "claude-opus-5-5")
        return question, completion["choices"][0]["message"]

    def test_the_next_step_continues_the_same_cli_with_the_results(self) -> None:
        question, message = self._first_step()
        self.assertEqual(json.loads(message["tool_calls"][0]["function"]["arguments"]), {"q": "a"})
        command = self.launched[0]
        self.assertEqual(command[command.index("--max-turns") + 1], str(claude_code._LIVE_MAX_TURNS))
        self.assertEqual((Path(self.cwds[0]) / "seen-live-marker").read_text(), "True")
        call = message["tool_calls"][0]
        heard = []
        body = claude_code._run_cli({"messages": [
            *question, message, {"role": "tool", "tool_call_id": call["id"], "content": "alpha, beta"},
        ], "tools": self.TOOLS}, "claude-opus-5-5", ceiling=60, on_text=heard.append)
        completion = claude_code._completion(body, "claude-opus-5-5")
        self.assertEqual(completion["choices"][0]["message"]["content"], "Gardens: alpha, beta")
        self.assertEqual(heard, ["Gardens: alpha, beta"])
        # The second step only counts its own model request.
        self.assertEqual(completion["usage"]["completion_tokens"], 7)
        self.assertEqual(len(self.launched), 1)
        # The turn ended on an answer: the CLI is kept for the next user turn.
        self.assertEqual(len(claude_code._live_sessions), 1)
        self.assertTrue(next(iter(claude_code._live_sessions)).startswith("conversation:"))
        self.assertTrue(Path(self.cwds[0]).exists())

    def _answered_turn(self):
        question, message = self._first_step()
        call = message["tool_calls"][0]
        conversation = [
            *question, message, {"role": "tool", "tool_call_id": call["id"], "content": "alpha, beta"},
        ]
        body = claude_code._run_cli({"messages": conversation, "tools": self.TOOLS}, "claude-opus-5-5", ceiling=60)
        answer = claude_code._completion(body, "claude-opus-5-5")["choices"][0]["message"]
        return [*conversation, answer]

    def test_the_next_user_turn_continues_the_same_cli_with_only_the_new_message(self) -> None:
        history = self._answered_turn()
        heard = []
        body = claude_code._run_cli(
            {"messages": [*history, {"role": "user", "content": "thanks"}], "tools": self.TOOLS},
            "claude-opus-5-5", ceiling=60, on_text=heard.append,
        )
        completion = claude_code._completion(body, "claude-opus-5-5")
        self.assertEqual(completion["choices"][0]["message"]["content"], "You said: thanks")
        self.assertEqual(heard, ["You said: thanks"])
        self.assertEqual(completion["usage"]["completion_tokens"], 4)
        self.assertEqual(len(self.launched), 1)
        # Only the new turn was written, not the conversation again.
        sent = json.loads((Path(self.cwds[0]) / "turn-2.json").read_text())
        blocks = sent["message"]["content"]
        self.assertEqual([json.loads(block["text"]) for block in blocks], [{"role": "user", "content": "thanks"}])
        # And the turn after that continues it again.
        history = [*history, {"role": "user", "content": "thanks"}, completion["choices"][0]["message"]]
        body = claude_code._run_cli(
            {"messages": [*history, {"role": "user", "content": "bye"}], "tools": self.TOOLS}, "claude-opus-5-5",
        )
        self.assertEqual(body["structured_output"]["content"], "You said: bye")
        self.assertEqual(len(self.launched), 1)

    def test_hermes_dropping_last_turns_context_still_continues(self) -> None:
        context = "\n\n<turn_context>\n[Provided by the application for this turn.]\n\nGrants: none\n</turn_context>"
        question = [{"role": "system", "content": "Be Bread."}, {"role": "user", "content": "List my gardens" + context}]
        body = claude_code._run_cli({"messages": question, "tools": self.TOOLS}, "claude-opus-5-5")
        message = claude_code._completion(body, "claude-opus-5-5")["choices"][0]["message"]
        call = message["tool_calls"][0]
        sent = [*question, message, {"role": "tool", "tool_call_id": call["id"], "content": "alpha"}]
        body = claude_code._run_cli({"messages": sent, "tools": self.TOOLS}, "claude-opus-5-5")
        answer = claude_code._completion(body, "claude-opus-5-5")["choices"][0]["message"]
        # What Hermes sends next: last turn's context gone from its user
        # message, reasoning replayed on its assistant messages, and this
        # turn's context on the new message.
        replayed = [
            question[0],
            {"role": "user", "content": "List my gardens"},
            {**message, "reasoning_content": "thinking..."},
            sent[-1],
            {**answer, "reasoning_content": "more thinking"},
            {"role": "user", "content": "thanks" + context},
        ]
        body = claude_code._run_cli({"messages": replayed, "tools": self.TOOLS}, "claude-opus-5-5")
        self.assertTrue(body["structured_output"]["content"].startswith("You said: thanks"))
        self.assertEqual(len(self.launched), 1)

    def test_another_model_is_switched_in_place(self) -> None:
        history = self._answered_turn()
        body = claude_code._run_cli(
            {"messages": [*history, {"role": "user", "content": "and now?"}], "tools": self.TOOLS},
            "claude-sonnet-5-5",
        )
        self.assertEqual(body["structured_output"]["content"], "You said: and now?")
        self.assertEqual(len(self.launched), 1)
        self.assertEqual((Path(self.cwds[0]) / "model-switched").read_text(), "claude-sonnet-5-5")
        self.assertEqual(next(iter(claude_code._live_sessions.values())).model, "claude-sonnet-5-5")

    def _fresh_instead(self, messages, closes=True, **payload):
        session = next(iter(claude_code._live_sessions.values()))
        with patch.object(claude_code, "_launch", return_value=SimpleNamespace(
            returncode=0, stdout=json.dumps({"type": "result", "is_error": False, "result": "fresh"}),
            stderr="", requests=[], drafted=None, reply=None,
        )) as launch:
            body = claude_code._run_cli({"messages": messages, "tools": self.TOOLS, **payload}, "claude-opus-5-5")
        self.assertEqual(body["structured_output"]["content"], "fresh")
        launch.assert_called_once()
        if closes:
            session.process.process.wait(timeout=10)
            self.assertFalse(session.process.alive())
        return launch

    def test_an_edited_answer_starts_a_fresh_cli(self) -> None:
        history = self._answered_turn()
        history[-1] = {**history[-1], "content": "Something else"}
        # Nothing matches the paused CLI, which is left to expire.
        launch = self._fresh_instead([*history, {"role": "user", "content": "thanks"}], closes=False)
        # The fresh call reads the whole conversation, as before.
        self.assertIn("Something else", launch.call_args.kwargs["input"])

    def test_another_effort_starts_a_fresh_cli(self) -> None:
        history = self._answered_turn()
        self._fresh_instead([*history, {"role": "user", "content": "thanks"}], reasoning_effort="high")

    def test_a_regenerated_answer_starts_a_fresh_cli(self) -> None:
        history = self._answered_turn()
        with patch.object(claude_code, "_launch", return_value=SimpleNamespace(
            returncode=0, stdout=json.dumps({"type": "result", "is_error": False, "result": "fresh"}),
            stderr="", requests=[], drafted=None, reply=None,
        )) as launch:
            body = claude_code._run_cli({"messages": history[:-1], "tools": self.TOOLS}, "claude-opus-5-5")
        self.assertEqual(body["structured_output"]["content"], "fresh")
        launch.assert_called_once()

    def test_the_switch_ends_the_cli_with_its_turn(self) -> None:
        with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_CONVERSATION_SESSIONS": "0"}):
            self._answered_turn()
        self.assertEqual(claude_code._live_sessions, {})
        self.assertFalse(Path(self.cwds[0]).exists())

    def test_anything_else_after_the_calls_starts_a_fresh_cli(self) -> None:
        question, message = self._first_step()
        session = next(iter(claude_code._live_sessions.values()))
        call = message["tool_calls"][0]
        with patch.object(claude_code, "_launch", return_value=SimpleNamespace(
            returncode=0, stdout=json.dumps({"type": "result", "is_error": False, "result": "fresh"}),
            stderr="", requests=[], drafted=None, reply=None,
        )) as launch:
            body = claude_code._run_cli({"messages": [
                *question, message, {"role": "tool", "tool_call_id": call["id"], "content": "alpha"},
                {"role": "user", "content": "actually, stop"},
            ], "tools": self.TOOLS}, "claude-opus-5-5")
        self.assertEqual(body["structured_output"]["content"], "fresh")
        launch.assert_called_once()
        self.assertEqual(claude_code._live_sessions, {})
        session.process.process.wait(timeout=10)
        self.assertFalse(session.process.alive())

    def test_other_functions_do_not_continue_the_session(self) -> None:
        question, message = self._first_step()
        call = message["tool_calls"][0]
        tail = [*question, message, {"role": "tool", "tool_call_id": call["id"], "content": "alpha"}]
        self.assertIsNone(claude_code._claim_live(tail, "another tool list"))
        self.assertEqual(claude_code._live_sessions, {})

    def test_a_limit_mid_turn_moves_the_step_to_the_next_account(self) -> None:
        root = Path(os.environ["CLAUDE_CONFIG_DIR"])
        sibling = "12345678-1234-4123-8123-123456789abc"
        store = root / ".breadboard" / "accounts"
        store.mkdir(parents=True)
        (store / (sibling + ".json")).write_text(json.dumps({"loggedIn": True, "email": "two@example.test"}))
        (store / "preferred.json").write_text(json.dumps("default"))
        reset = int(time.time()) + 5000
        with patch.dict(os.environ, {"FAKE_CLI_LIMIT_RESET": str(reset)}):
            question, message = self._first_step()
            session = next(iter(claude_code._live_sessions.values()))
            self.assertEqual(session.account, "default")
            call = message["tool_calls"][0]
            fresh = SimpleNamespace(
                returncode=0, stdout=json.dumps({"type": "result", "is_error": False, "result": "Gardens: alpha"}),
                stderr="", requests=[], drafted=None, reply=None,
            )
            with patch.object(claude_code, "_launch", return_value=fresh) as launch:
                body = claude_code._run_cli({"messages": [
                    *question, message, {"role": "tool", "tool_call_id": call["id"], "content": "alpha"},
                ], "tools": self.TOOLS}, "claude-opus-5-5", ceiling=60)
        # The step is answered, not failed, by a fresh call on the other account.
        self.assertEqual(body["structured_output"]["content"], "Gardens: alpha")
        launch.assert_called_once()
        self.assertEqual(launch.call_args.kwargs["env"]["CLAUDE_CONFIG_DIR"], str(store / sibling))
        # The fresh call reads the whole conversation, results included.
        self.assertIn("alpha", launch.call_args.kwargs["input"])
        # The limited account is remembered with its reset time.
        self.assertEqual(json.loads((store / "default.reset").read_text()), reset * 1000)
        self.assertEqual(claude_code._live_sessions, {})
        session.process.process.wait(timeout=10)
        self.assertFalse(session.process.alive())

    def test_a_limited_account_hands_the_call_to_the_next_in_a_working_directory(self) -> None:
        root = Path(os.environ["CLAUDE_CONFIG_DIR"])
        sibling = "12345678-1234-4123-8123-123456789abc"
        store = root / ".breadboard" / "accounts"
        store.mkdir(parents=True)
        (store / (sibling + ".json")).write_text(json.dumps({"loggedIn": True, "email": "two@example.test"}))
        (store / "preferred.json").write_text(json.dumps("default"))
        with patch.dict(os.environ, {"FAKE_CLI_LIMIT_AT_START": str(int(time.time()) + 5000)}):
            _question, message = self._first_step()
        self.assertTrue(message["tool_calls"])
        # Only the CLI runs in a call directory (stopping a CLI also spawns a process).
        clis = [existed for cwd, existed in zip(self.cwds, self.cwd_existed) if cwd]
        self.assertEqual(clis, [True, True])
        self.assertTrue([env for env, cwd in zip(self.envs, self.cwds) if cwd][-1].endswith(
            "12345678-1234-4123-8123-123456789abc"))

    def test_the_switch_turns_live_sessions_off(self) -> None:
        with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_LIVE_SESSIONS": "0"}):
            _question, message = self._first_step()
        self.assertTrue(message["tool_calls"])
        self.assertEqual(claude_code._live_sessions, {})
        command = self.launched[0]
        self.assertEqual(command[command.index("--max-turns") + 1], "5")


class SharedSystemTests(unittest.TestCase):
    """The system prompt keeps what chats share; each chat's own part opens its conversation."""

    COMMON = "\n\n".join(f"Shared rule {n}: " + "be precise. " * 40 for n in range(12))

    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(directory) / "splits.json"
        self.enterContext(patch.object(claude_code, "_split_path", return_value=self.path))
        self.enterContext(patch.object(claude_code, "_split_state", None))
        os.environ.pop("CHATMOCK_CLAUDE_CODE_SHARED_SYSTEM", None)

    def chat(self, persona):
        return self.COMMON + "\n\n" + persona + "\n\nArtifact rules."

    def test_a_later_chat_keeps_only_the_shared_part_in_the_system_prompt(self):
        first = claude_code._shared_system_split(self.chat("Persona: pirate."))
        self.assertEqual(first, (self.chat("Persona: pirate."), ""))
        kept, moved = claude_code._shared_system_split(self.chat("Persona: poet."))
        self.assertEqual(kept, self.COMMON)
        self.assertEqual(moved, "Persona: poet.\n\nArtifact rules.")
        self.assertEqual(kept + "\n\n" + moved, self.chat("Persona: poet."))
        # The next chat finds the same shared part, which is now cached.
        self.assertEqual(claude_code._shared_system_split(self.chat("Persona: chef."))[0], self.COMMON)

    def test_a_chat_keeps_its_split_even_after_a_restart(self):
        claude_code._shared_system_split(self.chat("Persona: pirate."))
        claude_code._shared_system_split(self.chat("Persona: poet."))
        with patch.object(claude_code, "_split_state", None):
            self.assertEqual(claude_code._shared_system_split(self.chat("Persona: pirate.")),
                             (self.chat("Persona: pirate."), ""))
            self.assertEqual(claude_code._shared_system_split(self.chat("Persona: poet."))[0], self.COMMON)
        self.assertNotIn("pirate", self.path.read_text())

    def test_a_short_shared_part_is_not_split_off(self):
        claude_code._shared_system_split("Be Bread.\n\nPersona: pirate.")
        self.assertEqual(claude_code._shared_system_split("Be Bread.\n\nPersona: poet."),
                         ("Be Bread.\n\nPersona: poet.", ""))

    def test_the_switch_keeps_the_whole_message(self):
        claude_code._shared_system_split(self.chat("Persona: pirate."))
        with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_SHARED_SYSTEM": "0"}):
            self.assertEqual(claude_code._shared_system_split(self.chat("Persona: poet.")),
                             (self.chat("Persona: poet."), ""))


class CacheTtlTests(unittest.TestCase):
    """The CLI writes the 5-minute prompt cache unless the 1-hour one is asked for."""

    def test_the_five_minute_cache_is_the_default(self):
        env = {"ENABLE_PROMPT_CACHING_1H": "1"}
        with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_CACHE_TTL": ""}):
            claude_code._set_cache_ttl(env)
        self.assertEqual(env, {"FORCE_PROMPT_CACHING_5M": "1"})

    def test_the_hour_cache_can_be_kept(self):
        env = {"FORCE_PROMPT_CACHING_5M": "1"}
        with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_CACHE_TTL": "1h"}):
            claude_code._set_cache_ttl(env)
        self.assertEqual(env, {})


class HeldSessionLimitTests(unittest.TestCase):
    """Few paused CLIs are kept, and a waiting conversation gives way first."""

    def setUp(self):
        self.addCleanup(LiveSessionTests._close_all)
        LiveSessionTests._close_all()
        self.closed = []

    def _session(self, name):
        session = SimpleNamespace(
            name=name, expires=0.0, calls={}, digests=[],
            process=SimpleNamespace(alive=lambda: True),
        )
        session.close = lambda: self.closed.append(name)
        return session

    def test_each_session_is_kept_under_its_own_key(self):
        claude_code._keep(self._session("step"), frozenset({"call_1"}))
        claude_code._keep(self._session("chat"), "conversation:a")
        self.assertEqual(claude_code._live_sessions[frozenset({"call_1"})].name, "step")
        self.assertEqual(claude_code._live_sessions["conversation:a"].name, "chat")

    def test_the_oldest_waiting_conversation_is_closed_beyond_the_limit(self):
        with patch.dict(os.environ, {"CHATMOCK_CLAUDE_CODE_MAX_CONVERSATIONS": "2"}):
            claude_code._keep(self._session("step"), frozenset({"call_1"}))
            for name in ("one", "two", "three"):
                claude_code._keep(self._session(name), f"conversation:{name}")
                time.sleep(0.01)
        self.assertEqual(self.closed, ["one"])
        self.assertEqual(
            sorted(session.name for session in claude_code._live_sessions.values()), ["step", "three", "two"],
        )

    def test_a_full_house_drops_a_conversation_before_a_paused_turn(self):
        with patch.object(claude_code, "_MAX_LIVE_SESSIONS", 3):
            claude_code._keep(self._session("chat"), "conversation:a")
            time.sleep(0.01)
            claude_code._keep(self._session("step-1"), frozenset({"call_1"}))
            claude_code._keep(self._session("step-2"), frozenset({"call_2"}))
            claude_code._keep(self._session("step-3"), frozenset({"call_3"}))
        self.assertEqual(self.closed, ["chat"])


class LiveToolServerTests(unittest.TestCase):
    """In a live session the tool server answers a held call with Breadboard's result."""

    def test_result_waits_for_windows_writer_without_skipping_a_step(self) -> None:
        from chatmock.providers.claude_tools_mcp import LiveResults

        with tempfile.TemporaryDirectory() as directory:
            live = LiveResults(directory)
            with patch.object(Path, "read_text", side_effect=PermissionError()):
                self.assertIsNone(live.result("garden_list", {}, 0))
            self.assertEqual(live.step, 1)
            entries = json.dumps([{"name": "garden_list", "content": "ready"}])
            with patch.object(Path, "read_text", side_effect=[PermissionError(), entries]):
                self.assertEqual(live.result("garden_list", {}, 5), "ready")
            self.assertEqual(live.step, 2)

    def test_a_held_call_returns_the_result_handed_over(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            tools = Path(directory) / "functions.json"
            tools.write_text(json.dumps(ToolServerTests.FUNCTIONS), encoding="utf-8")
            (Path(directory) / "live.json").write_text(json.dumps({"hold_seconds": 20}), encoding="utf-8")
            server = subprocess.Popen(
                [sys.executable, "-I", str(claude_code._MCP_SCRIPT), str(tools)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
            )
            try:
                def ask(request_id, arguments):
                    server.stdin.write(json.dumps({"jsonrpc": "2.0", "id": request_id, "method": "tools/call",
                                                   "params": {"name": "garden_list", "arguments": arguments}}) + chr(10))
                    server.stdin.flush()

                ask(1, {"q": "a", "n": 1})
                ask(2, {"q": "b"})
                time.sleep(0.3)
                (Path(directory) / "results-1.json").write_text(json.dumps([
                    {"key": claude_code.live_call_key("garden_list", {"q": "b"}), "name": "garden_list", "content": "B"},
                    {"key": claude_code.live_call_key("garden_list", {"n": 1, "q": "a"}), "name": "garden_list", "content": "A"},
                ]), encoding="utf-8")
                first = json.loads(server.stdout.readline())
                second = json.loads(server.stdout.readline())
                ask(3, {"q": "c"})
                (Path(directory) / "results-2.json").write_text(json.dumps([
                    {"key": "re-serialised", "name": "garden_list", "content": "C"},
                ]), encoding="utf-8")
                third = json.loads(server.stdout.readline())
            finally:
                server.stdin.close()
                server.wait(timeout=10)
                server.stdout.close()
        self.assertEqual((first["id"], first["result"]["content"][0]["text"]), (1, "A"))
        self.assertEqual((second["id"], second["result"]["content"][0]["text"]), (2, "B"))
        self.assertEqual((third["id"], third["result"]["content"][0]["text"]), (3, "C"))


def _credentials() -> ResolvedCredentials:
    return ResolvedCredentials(
        provider_id="cliproxy",
        api_key="loopback",
        base_url="http://127.0.0.1:8317/v1",
        usable=True,
        reason=None,
    )


def _cli_body(*, content: str = "ok", tool_calls=None):
    return {
        "is_error": False,
        "structured_output": {
            "content": content,
            "tool_calls": tool_calls or [],
        },
        "usage": {
            "input_tokens": 5,
            "cache_read_input_tokens": 7,
            "cache_creation_input_tokens": 11,
            "output_tokens": 13,
        },
    }


def _turns(stdin: str):
    """The conversation turns the CLI was sent: one JSON turn per content block."""
    message = json.loads(stdin)
    assert message["type"] == "user"
    return [json.loads(block["text"]) for block in message["message"]["content"]]


class ClaudeCodeBridgeTests(unittest.TestCase):
    """The structured-output path: still used when a function is required, and as the fallback."""

    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {
            "CLAUDE_CONFIG_DIR": directory,
            "CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS": "0",
        }))
        self.profile_root = Path(directory)

    def test_quota_retries_the_same_turn_and_remembers_the_cooldown(self):
        sibling = "12345678-1234-4123-8123-123456789abc"
        store = self.profile_root / ".breadboard" / "accounts"
        store.mkdir(parents=True)
        (store / (sibling + ".json")).write_text(json.dumps({"loggedIn": True, "email": "two@example.test"}))
        (store / "preferred.json").write_text(json.dumps("default"))
        reset = int(time.time()) + 5000
        frames = [{"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "resetsAt": reset}},
                  {"type": "result", "is_error": True, "result": "Capacity unavailable"}]
        limited = SimpleNamespace(returncode=1, stdout="\n".join(map(json.dumps, frames)), stderr="")
        success = SimpleNamespace(returncode=0, stdout=json.dumps(_cli_body(content="handled")), stderr="")
        payload = {"messages": [{"role": "user", "content": "test"}]}
        with (patch.object(claude_code, "_claude_executable", return_value="claude"),
              patch.object(claude_code, "_launch", side_effect=[limited, success, success, success]) as launch):
            for _ in range(2):
                self.assertEqual(claude_code._run_cli(payload, "claude-sonnet-5")["structured_output"]["content"], "handled")
            self.assertEqual(json.loads((store / "default.reset").read_text()), reset * 1000)
            (store / "default.reset").write_text("0")
            claude_code._run_cli(payload, "claude-sonnet-5")
        self.assertEqual([c.kwargs["env"]["CLAUDE_CONFIG_DIR"] for c in launch.call_args_list],
                         list(map(str, [self.profile_root, store / sibling, store / sibling, self.profile_root])))
        self.assertEqual(len({c.kwargs["input"] for c in launch.call_args_list}), 1)

    def test_authentication_failure_leaves_preferences_and_cooldowns_alone(self):
        with self.assertRaises(ProviderError) as error:
            claude_code._parse_cli_result('{"is_error":true,"result":"Invalid API key"}', "", 1)
        self.assertNotEqual(error.exception.status_code, 429)
        self.assertFalse((self.profile_root / ".breadboard" / "accounts").exists())

    def test_a_refused_sign_in_hands_the_call_to_the_next_account_without_a_rest(self):
        sibling = "12345678-1234-4123-8123-123456789abc"
        store = self.profile_root / ".breadboard" / "accounts"
        store.mkdir(parents=True)
        (store / (sibling + ".json")).write_text(json.dumps({"loggedIn": True, "email": "two@example.test"}))
        (store / "preferred.json").write_text(json.dumps("default"))
        refused = SimpleNamespace(returncode=1, stdout=json.dumps(
            {"type": "result", "is_error": True, "result": "OAuth token has been revoked. Please run /login."}), stderr="")
        success = SimpleNamespace(returncode=0, stdout=json.dumps(_cli_body(content="handled")), stderr="")
        payload = {"messages": [{"role": "user", "content": "test"}]}
        with (patch.object(claude_code, "_claude_executable", return_value="claude"),
              patch.object(claude_code, "_launch", side_effect=[refused, success]) as launch):
            self.assertEqual(claude_code._run_cli(payload, "claude-sonnet-5")["structured_output"]["content"], "handled")
        self.assertEqual([c.kwargs["env"]["CLAUDE_CONFIG_DIR"] for c in launch.call_args_list],
                         [str(self.profile_root), str(store / sibling)])
        self.assertFalse((store / "default.reset").exists())

    def test_folders_signed_in_to_one_subscription_count_once(self):
        stale = "12345678-1234-4123-8123-123456789abc"
        other = "87654321-4321-4321-8321-cba987654321"
        store = self.profile_root / ".breadboard" / "accounts"
        for account, recorded, actual in ((stale, "one@example.test", "two@example.test"),
                                          (other, "two@example.test", "two@example.test")):
            (store / account).mkdir(parents=True)
            (store / (account + ".json")).write_text(json.dumps({"loggedIn": True, "email": recorded}))
            (store / account / ".claude.json").write_text(json.dumps(
                {"oauthAccount": {"emailAddress": actual, "accountUuid": "uuid-" + actual}}))
        (self.profile_root / ".claude.json").write_text(json.dumps(
            {"oauthAccount": {"emailAddress": "one@example.test", "accountUuid": "uuid-one"}}))
        # The stale record once hid the real one@ folder and offered two@ twice.
        offered = claude_profiles.candidates(self.profile_root)
        self.assertEqual(len(offered), 2)
        self.assertIn("default", offered)

    def test_a_session_on_one_account_still_sees_the_whole_pool(self):
        folder = self.profile_root / ".breadboard" / "accounts" / "12345678-1234-4123-8123-123456789abc"
        with patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(folder)}):
            self.assertEqual(claude_profiles.root(), self.profile_root.resolve())

    def test_only_claude_subscription_models_are_intercepted(self) -> None:
        self.assertTrue(claude_code.is_claude_model("claude-sonnet-5"))
        self.assertTrue(claude_code.is_claude_model("cliproxy/claude-opus-5"))
        self.assertFalse(claude_code.is_claude_model("gemini-3-pro"))

        cliproxy = provider_spec("cliproxy")
        self.assertIsNotNone(cliproxy)
        self.assertIs(dispatch._client_for_model(cliproxy, "claude-sonnet-5"), claude_code)
        self.assertIsNot(dispatch._client_for_model(cliproxy, "gemini-3-pro"), claude_code)

    def test_tool_choice_is_encoded_in_the_structured_schema(self) -> None:
        tools = [
            {
                "name": "weather",
                "description": "Weather",
                "parameters": {"type": "object"},
            }
        ]
        forbidden = claude_code._output_schema({"tool_choice": "none"}, tools)
        self.assertEqual(forbidden["properties"]["tool_calls"]["maxItems"], 0)

        required = claude_code._output_schema({"tool_choice": "required"}, tools)
        self.assertEqual(required["properties"]["tool_calls"]["minItems"], 1)
        self.assertEqual(
            required["properties"]["tool_calls"]["items"]["properties"]["name"]["enum"],
            ["weather"],
        )

    def test_non_streaming_response_translates_text_tools_and_usage(self) -> None:
        body = _cli_body(
            content="Checking.",
            tool_calls=[{"name": "weather", "arguments": {"city": "Eindhoven"}}],
        )
        with patch.object(claude_code, "_run_cli", return_value=body):
            response = claude_code.request_chat(
                _credentials(),
                {
                    "messages": [{"role": "user", "content": "Weather?"}],
                    "tools": [
                        {
                            "type": "function",
                            "function": {
                                "name": "weather",
                                "parameters": {"type": "object"},
                            },
                        }
                    ],
                },
                "claude-sonnet-5",
                stream=False,
            )
        completion = response.json()
        choice = completion["choices"][0]
        self.assertEqual(choice["finish_reason"], "tool_calls")
        self.assertEqual(choice["message"]["tool_calls"][0]["function"]["name"], "weather")
        self.assertEqual(
            json.loads(choice["message"]["tool_calls"][0]["function"]["arguments"]),
            {"city": "Eindhoven"},
        )
        self.assertEqual(completion["usage"]["prompt_tokens"], 23)
        self.assertEqual(completion["usage"]["total_tokens"], 36)

    def test_stream_is_valid_openai_sse_and_finishes(self) -> None:
        with patch.object(claude_code, "_run_cli", return_value=_cli_body(content="hello")):
            response = claude_code.request_chat(
                _credentials(),
                {
                    "messages": [{"role": "user", "content": "Hi"}],
                    "stream_options": {"include_usage": True},
                },
                "claude-sonnet-5",
                stream=True,
            )
        text = b"".join(openai_compatible.relay_stream(response)).decode("utf-8")
        self.assertIn('"content":"hello"', text)
        self.assertIn('"usage":', text)
        self.assertTrue(text.endswith("data: [DONE]\n\n"))

    def test_cli_is_constrained_and_receives_the_conversation_on_stdin(self) -> None:
        captured = {}

        def fake_run(command, **kwargs):
            captured["command"] = command
            captured["input"] = kwargs["input"]
            return SimpleNamespace(
                returncode=0,
                stdout=json.dumps(_cli_body(content="safe")),
                stderr="",
            )

        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_run),
        ):
            result = claude_code._run_cli(
                {
                    "messages": [{"role": "user", "content": "hello"}],
                    "reasoning_effort": "high",
                },
                "claude-sonnet-5",
            )

        self.assertEqual(result["structured_output"]["content"], "safe")
        command = captured["command"]
        self.assertIn("--no-session-persistence", command)
        self.assertEqual(command[command.index("--tools") + 1], "")
        self.assertEqual(command[command.index("--setting-sources") + 1], "")
        self.assertEqual(command[command.index("--effort") + 1], "high")
        self.assertEqual(command[command.index("--input-format") + 1], "stream-json")
        self.assertEqual(_turns(captured["input"]), [{"role": "user", "content": "hello"}])

    def test_system_message_moves_to_the_cached_system_prompt(self) -> None:
        captured = {}

        def fake_run(command, **kwargs):
            prompt = Path(command[command.index("--system-prompt-file") + 1])
            captured["system"] = prompt.read_text(encoding="utf-8")
            captured["input"] = kwargs["input"]
            return SimpleNamespace(returncode=0, stdout=json.dumps(_cli_body(content="ok")), stderr="")

        messages = [
            {"role": "system", "content": "STANDING RULES: answer briefly."},
            {"role": "user", "content": "hello"},
            {"role": "system", "content": "A later system note stays in place."},
        ]
        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_run),
        ):
            claude_code._run_cli({"messages": messages}, "claude-sonnet-5")

        self.assertIn("STANDING RULES: answer briefly.", captured["system"])
        self.assertNotIn("STANDING RULES", captured["input"])
        self.assertEqual(_turns(captured["input"]), messages[1:])

    def test_each_call_extends_the_previous_calls_input(self) -> None:
        # The provider cache reads history back only when a call's blocks begin
        # with exactly the previous call's blocks.
        system = {"role": "system", "content": "rules"}
        first = [system, {"role": "user", "content": "List my gardens."}]
        second = first + [
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "garden_list", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "c1", "content": "[\"a\"]"},
        ]

        def blocks(messages):
            _system, turns = claude_code._split_conversation(messages)
            return json.loads(claude_code._conversation_input(turns))["message"]["content"]

        earlier, later = blocks(first), blocks(second)
        self.assertEqual(later[: len(earlier)], earlier)
        self.assertEqual(len(later), len(earlier) + 2)
        payload = {"messages": first}
        self.assertEqual(
            claude_code._system_prompt(payload, [], 0, "rules"),
            claude_code._system_prompt({"messages": second}, [], 0, "rules"),
        )

    def test_one_call_outlasts_a_whole_generated_mini_app(self) -> None:
        # The in-chat visualizer asks for a complete three-file app as a single
        # structured tool argument. A replayed generation took 265s at default
        # effort, and real turns add `--effort high` and a far longer
        # conversation, so a budget near that measurement cuts finished work off
        # mid-answer — which is what the old 240s ceiling did.
        self.assertGreaterEqual(claude_code._request_timeout_seconds(), 480)
        # ...but it still has to lose to the OpenAI client's own ten-minute
        # default, or the caller reports a bare read timeout instead of the
        # explanation below.
        self.assertLess(claude_code._MAX_REQUEST_TIMEOUT_SECONDS, 600)

    def test_an_unfinished_call_reports_the_limit_it_hit(self) -> None:
        def fake_run(command, **kwargs):
            raise claude_code._CliStopped("ceiling", kwargs["ceiling"])

        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_run),
            patch.dict("os.environ", {"CHATMOCK_CLAUDE_CODE_TIMEOUT_SECONDS": "300"}),
            patch.dict(claude_code._ceiling_stops, {}, clear=True),
        ):
            with self.assertRaises(claude_code.ProviderError) as caught:
                claude_code._run_cli({"messages": []}, "claude-sonnet-5")

        # The message is the assistant's answer, so it must say what the limit
        # was rather than leave "timed out" to be read as a dead end.
        self.assertIn("300 seconds", str(caught.exception))

    def test_a_call_stopped_at_its_ceiling_is_not_run_again_unchanged(self) -> None:
        launches = []

        def fake_run(command, **kwargs):
            launches.append(kwargs["input"])
            raise claude_code._CliStopped("ceiling", kwargs["ceiling"])

        same = {"messages": [{"role": "user", "content": "rebuild the whole site"}]}
        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_run),
            patch.dict(claude_code._ceiling_stops, {}, clear=True),
        ):
            messages = []
            for _attempt in range(3):  # Hermes retries a failed call three times
                with self.assertRaises(claude_code.ProviderError) as caught:
                    claude_code._run_cli(same, "claude-opus-5-5", ceiling=1800)
                messages.append(str(caught.exception))
            self.assertEqual(len(launches), 1)
            self.assertIn("1800 seconds", messages[2])
            self.assertIn("not being repeated", messages[2])
            # A changed request, or another model, is a new request.
            with self.assertRaises(claude_code.ProviderError):
                claude_code._run_cli(
                    {"messages": [{"role": "user", "content": "rebuild only the header"}]},
                    "claude-opus-5-5", ceiling=1800,
                )
            with self.assertRaises(claude_code.ProviderError):
                claude_code._run_cli(same, "claude-sonnet-5-5", ceiling=1800)
            self.assertEqual(len(launches), 3)

    def test_a_remembered_ceiling_stop_expires(self) -> None:
        with patch.dict(claude_code._ceiling_stops, {}, clear=True):
            claude_code._remember_ceiling_stop("k", "stopped")
            self.assertEqual(claude_code._recent_ceiling_stop("k"), "stopped")
            at, message = claude_code._ceiling_stops["k"]
            claude_code._ceiling_stops["k"] = (at - claude_code._CEILING_MEMORY_SECONDS - 1, message)
            self.assertIsNone(claude_code._recent_ceiling_stop("k"))

    def _python_cli(self, script: str) -> list:
        return [sys.executable, "-I", "-c", script]

    def test_a_cli_that_keeps_producing_output_is_never_cut_off_by_silence(self) -> None:
        # Seen 2026-11-28: a chat step still generating at 540s was killed,
        # retried three times by Hermes, and the turn failed after 34 minutes.
        # Output, not the stopwatch, says whether the CLI is working.
        script = (
            "import sys, time, json\n"
            "sys.stdin.read()\n"
            "for _ in range(6):\n"
            "    print(json.dumps({'type': 'stream_event', 'event': {}}), flush=True)\n"
            "    time.sleep(0.3)\n"
            "print(json.dumps({'type': 'result', 'is_error': False}), flush=True)\n"
        )
        done = claude_code._launch(
            self._python_cli(script), input="[]", cwd=tempfile.gettempdir(),
            env=dict(os.environ), ceiling=60, idle_limit=1.2,
        )
        self.assertEqual(done.returncode, 0)
        # Delta frames are liveness only; the parser gets the result frame.
        self.assertNotIn("stream_event", done.stdout)
        self.assertIn('"result"', done.stdout)

    def test_a_silent_cli_is_stopped_long_before_the_ceiling(self) -> None:
        script = "import sys, time\nsys.stdin.read()\ntime.sleep(60)\n"
        started = time.monotonic()
        with self.assertRaises(claude_code._CliStopped) as stopped:
            claude_code._launch(
                self._python_cli(script), input="[]", cwd=tempfile.gettempdir(),
                env=dict(os.environ), ceiling=60, idle_limit=1,
            )
        self.assertEqual(stopped.exception.kind, "idle")
        self.assertLess(time.monotonic() - started, 30)

    def test_a_long_streaming_call_keeps_the_caller_alive_then_answers(self) -> None:
        def slow_cli(*_args, **_kwargs):
            time.sleep(0.5)
            return _cli_body(content="finished")

        with (
            patch.object(claude_code, "_run_cli", side_effect=slow_cli),
            patch.object(claude_code, "_STREAM_COMMIT_SECONDS", 0.05),
            patch.object(claude_code, "_KEEPALIVE_SECONDS", 0.1),
        ):
            response = claude_code.request_chat(
                _credentials(), {"messages": [{"role": "user", "content": "Hi"}]},
                "claude-sonnet-5", stream=True,
            )
            frames = [line for line in openai_compatible.relay_stream(response)]
        text = b"".join(frames).decode("utf-8")
        # Empty-choices chunks, not SSE comments: clients drop comments before
        # their stall detectors see them.
        self.assertIn('"delta":{"role":"assistant"}', frames[0].decode("utf-8"))
        self.assertIn('"choices":[]', frames[1].decode("utf-8"))
        self.assertIn('"content":"finished"', text)
        self.assertTrue(text.endswith("data: [DONE]\n\n"))

    def _stream_frames(self, cli, payload=None):
        with (
            patch.object(claude_code, "_run_cli", side_effect=cli),
            patch.object(claude_code, "_STREAM_COMMIT_SECONDS", 5),
            patch.object(claude_code, "_KEEPALIVE_SECONDS", 0.1),
        ):
            response = claude_code.request_chat(
                _credentials(),
                payload or {"messages": [{"role": "user", "content": "Hi"}], "stream_options": {"include_usage": True}},
                "claude-opus-5-5", stream=True,
            )
            arrivals = []
            for line in openai_compatible.relay_stream(response):
                arrivals.append((time.monotonic(), line.decode("utf-8")))
        return arrivals

    @staticmethod
    def _deltas(arrivals):
        out = []
        for _at, text in arrivals:
            for line in text.splitlines():
                if line.startswith("data: {"):
                    out.append(json.loads(line[len("data: "):]))
        return out

    def test_answer_text_reaches_the_caller_while_the_call_is_still_running(self) -> None:
        finished = {}

        def writing_cli(*_args, on_text=None, **_kwargs):
            for piece in ("The essay ", "arrives ", "piece by piece."):
                on_text(piece)
                time.sleep(0.3)
            finished["at"] = time.monotonic()
            return _cli_body(content="The essay arrives piece by piece.")

        arrivals = self._stream_frames(writing_cli)
        first_text = next(at for at, text in arrivals if '"content":"The essay "' in text)
        # The first words are out long before the call ends, not after it.
        self.assertLess(first_text, finished["at"] - 0.4)
        content = "".join(
            frame["choices"][0]["delta"].get("content") or ""
            for frame in self._deltas(arrivals) if frame.get("choices")
        )
        # Sent once: the final content repeats what was streamed and adds nothing.
        self.assertEqual(content, "The essay arrives piece by piece.")
        frames = self._deltas(arrivals)
        self.assertEqual(frames[-2]["choices"][0]["finish_reason"], "stop")
        self.assertEqual(frames[-1]["usage"]["completion_tokens"], 13)
        self.assertTrue(arrivals[-1][1].endswith("data: [DONE]\n\n"))

    def test_a_lead_in_is_streamed_and_its_function_calls_follow(self) -> None:
        def calling_cli(*_args, on_text=None, **_kwargs):
            on_text("I will read both files first.")
            time.sleep(0.2)
            return _cli_body(
                content="I will read both files first.",
                tool_calls=[{"name": "garden_list", "arguments": {"q": "x"}}],
            )

        frames = self._deltas(self._stream_frames(calling_cli))
        deltas = [frame["choices"][0] for frame in frames if frame.get("choices")]
        self.assertEqual(
            "".join(d["delta"].get("content") or "" for d in deltas), "I will read both files first."
        )
        calls = [d["delta"]["tool_calls"][0] for d in deltas if d["delta"].get("tool_calls")]
        self.assertEqual([c["function"]["name"] for c in calls], ["garden_list"])
        self.assertEqual(deltas[-1]["finish_reason"], "tool_calls")

    def test_only_the_missing_part_of_the_final_answer_is_sent_after_live_text(self) -> None:
        rest = claude_code._rest_of_answer
        self.assertEqual(rest("", "Whole answer."), "Whole answer.")
        self.assertEqual(rest("Whole answer.", "Whole answer."), "")
        self.assertEqual(rest("Whole ", "Whole answer."), "answer.")
        # A final version that only adds a lead-in before the same text.
        self.assertEqual(rest("# Essay body", "Here is the essay.\n\n# Essay body"), "")
        self.assertEqual(rest("Working notes.", "The real answer."), "\n\nThe real answer.")
        self.assertEqual(rest("Lead-in.", ""), "")

    def test_a_failure_after_live_text_is_reported_inside_the_stream(self) -> None:
        def failing_cli(*_args, on_text=None, **_kwargs):
            on_text("Half an ans")
            time.sleep(0.2)
            raise ProviderError("Claude Code stopped producing output for 240 seconds")

        frames = self._deltas(self._stream_frames(failing_cli))
        self.assertIn("240 seconds", frames[-1]["error"]["message"])

    def test_a_caller_that_leaves_stops_the_cli(self) -> None:
        cancelled = threading.Event()

        def endless_cli(*_args, on_text=None, cancel=None, **_kwargs):
            on_text("Starting")
            cancel.wait(10)
            cancelled.set()
            raise ProviderError("The request was cancelled before Claude Code finished.")

        with (
            patch.object(claude_code, "_run_cli", side_effect=endless_cli),
            patch.object(claude_code, "_KEEPALIVE_SECONDS", 0.1),
        ):
            response = claude_code.request_chat(
                _credentials(), {"messages": []}, "claude-opus-5-5", stream=True,
            )
            stream = openai_compatible.relay_stream(response)
            next(stream)
            next(stream)
            stream.close()
            response.close()
        self.assertTrue(cancelled.wait(5))

    def test_a_caller_that_hangs_up_before_any_text_stops_the_cli_at_once(self) -> None:
        import socket as socket_module

        server_side, client_side = socket_module.socketpair()
        cancelled = threading.Event()

        def thinking_cli(*_args, cancel=None, **_kwargs):
            # Still thinking: no text for a long time.
            cancel.wait(20)
            cancelled.set()
            raise ProviderError("The request was cancelled before Claude Code finished.")

        self.assertFalse(claude_code._caller_gone(server_side))
        threading.Timer(0.4, client_side.close).start()
        started = time.monotonic()
        with (
            patch.object(claude_code, "_run_cli", side_effect=thinking_cli),
            patch.object(claude_code, "_caller_socket", return_value=server_side),
            patch.object(claude_code, "_CLIENT_POLL_SECONDS", 0.1),
        ):
            with self.assertRaises(ProviderError) as caught:
                claude_code.request_chat(_credentials(), {"messages": []}, "claude-opus-5-5", stream=True)
        self.assertIn("cancelled", str(caught.exception))
        # Not the 45-second commit wait: within moments of the hang-up.
        self.assertLess(time.monotonic() - started, 5)
        self.assertTrue(cancelled.wait(5))
        self.assertTrue(claude_code._caller_gone(server_side))
        server_side.close()
        self.assertTrue(claude_code._caller_gone(server_side))
        self.assertFalse(claude_code._caller_gone(None))

    def test_a_caller_that_hangs_up_mid_answer_is_noticed_without_a_write(self) -> None:
        import socket as socket_module

        server_side, client_side = socket_module.socketpair()
        cancelled = threading.Event()

        def slow_cli(*_args, on_text=None, cancel=None, **_kwargs):
            on_text("First words")
            cancel.wait(20)
            cancelled.set()
            raise ProviderError("The request was cancelled before Claude Code finished.")

        with (
            patch.object(claude_code, "_run_cli", side_effect=slow_cli),
            patch.object(claude_code, "_caller_socket", return_value=server_side),
            patch.object(claude_code, "_CLIENT_POLL_SECONDS", 0.1),
        ):
            response = claude_code.request_chat(_credentials(), {"messages": []}, "claude-opus-5-5", stream=True)
            stream = openai_compatible.relay_stream(response)
            next(stream)
            next(stream)
            client_side.close()
            # The relay simply ends; it is the hang-up, not a failed write, that stops the CLI.
            rest = list(stream)
        self.assertTrue(cancelled.wait(5))
        self.assertNotIn(b"[DONE]", b"".join(rest))
        server_side.close()

    def test_a_late_failure_is_reported_inside_the_stream(self) -> None:
        def failing_cli(*_args, **_kwargs):
            time.sleep(0.3)
            raise ProviderError("Claude Code stopped producing output for 240 seconds")

        with (
            patch.object(claude_code, "_run_cli", side_effect=failing_cli),
            patch.object(claude_code, "_STREAM_COMMIT_SECONDS", 0.05),
            patch.object(claude_code, "_KEEPALIVE_SECONDS", 0.1),
        ):
            response = claude_code.request_chat(
                _credentials(), {"messages": []}, "claude-sonnet-5", stream=True,
            )
            text = b"".join(openai_compatible.relay_stream(response)).decode("utf-8")
        last = json.loads(text.strip().splitlines()[-1][len("data: "):])
        self.assertIn("240 seconds", last["error"]["message"])

    def test_a_quick_failure_is_still_a_real_http_error(self) -> None:
        # Rate limits and sign-in problems surface in seconds; dispatch needs
        # them raised, not buried in a 200 stream, to fall back on.
        with patch.object(claude_code, "_run_cli", side_effect=ProviderError("limited", status_code=429)):
            with self.assertRaises(ProviderError):
                claude_code.request_chat(_credentials(), {"messages": []}, "claude-sonnet-5", stream=True)

    def test_the_timeout_override_is_clamped_to_a_usable_range(self) -> None:
        for value, expected in (
            ("900", claude_code._MAX_REQUEST_TIMEOUT_SECONDS),
            ("1", claude_code._MIN_REQUEST_TIMEOUT_SECONDS),
            ("not-a-number", claude_code._DEFAULT_REQUEST_TIMEOUT_SECONDS),
            ("360", 360),
        ):
            with patch.dict(
                "os.environ", {"CHATMOCK_CLAUDE_CODE_TIMEOUT_SECONDS": value}
            ):
                self.assertEqual(claude_code._request_timeout_seconds(), expected)

    def test_image_parts_become_readable_files_for_the_cli(self) -> None:
        # The conversation reaches the CLI as stdin prompt text, so an inline
        # data URL arrives as tens of thousands of base64 tokens the model can
        # only describe, never see. The bridge must deliver pixels as files the
        # CLI's Read tool renders natively.
        png = b"\x89PNG\r\n\x1a\nnot-a-real-image"
        data_url = "data:image/png;base64," + base64.b64encode(png).decode("ascii")
        payload = {
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "What color is this?"},
                        {"type": "image_url", "image_url": {"url": data_url}},
                        {
                            "type": "image_url",
                            "image_url": {"url": "https://example.test/a.png"},
                        },
                    ],
                }
            ]
        }
        captured = {}

        def fake_run(command, **kwargs):
            captured["command"] = command
            captured["input"] = kwargs["input"]
            captured["files"] = [p.read_bytes() for p in Path(image_dir).glob("attachment-*.png")]
            return SimpleNamespace(
                returncode=0,
                stdout=json.dumps(_cli_body(content="Red")),
                stderr="",
            )

        inputs = []
        with (
            tempfile.TemporaryDirectory() as image_dir,
            patch.object(claude_code, "_image_dir", return_value=Path(image_dir)),
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_run),
        ):
            for _call in range(2):
                claude_code._run_cli(payload, "claude-sonnet-5")
                inputs.append(captured["input"])

        command = captured["command"]
        self.assertEqual(command[command.index("--tools") + 1], "Read")
        self.assertEqual(command[command.index("--max-turns") + 1], "8")
        # Read may open the folder the images were written to.
        self.assertEqual(command[command.index("--add-dir") + 1], image_dir)
        # The decoded pixels were on disk for the CLI's Read tool at run time,
        # once, however many calls pointed at them...
        self.assertEqual(captured["files"], [png])
        # ...and the stdin conversation carries pointers, never base64.
        parts = _turns(captured["input"])[0]["content"]
        self.assertTrue(all(part["type"] == "text" for part in parts))
        self.assertIn(image_dir, parts[1]["text"])
        self.assertIn("Read tool", parts[1]["text"])
        # The pointer reads the same on every call: a path that changed would
        # change the turn's text and defeat the provider cache behind it.
        self.assertEqual(inputs[0], inputs[1])
        self.assertIn("https://example.test/a.png", parts[2]["text"])
        self.assertNotIn(data_url, captured["input"])
        # Copy-on-write: dispatch's failover chain reuses this payload, so the
        # original image parts must survive for non-CLI substitute models.
        self.assertEqual(
            payload["messages"][0]["content"][1]["image_url"]["url"], data_url
        )

    def test_the_conversation_envelope_is_never_answered_as_user_speech(self) -> None:
        # The CLI takes the whole conversation as prompt text, so the JSON
        # envelope is visible to the model as if the user had typed it. Without
        # these rules a plain greeting came back with an unrequested note about
        # runtime metadata and routing aliases.
        prompt = claude_code._system_prompt({"tool_choice": "auto"}, [])
        self.assertIn("transport scaffolding", prompt)
        self.assertIn("never describe, quote, correct, or remark on it", prompt)
        self.assertIn("They are not user speech", prompt)
        self.assertIn("Answer only what the newest user message actually asks", prompt)
        self.assertIn("routing aliases", prompt)

    def test_dispatch_resolves_the_public_subscription_id(self) -> None:
        resolved = resolve_model("cliproxy/claude-sonnet-5")
        self.assertEqual(resolved.upstream_model, "claude-sonnet-5")
        self.assertIs(dispatch._client_for_model(resolved.provider, resolved.upstream_model), claude_code)

    def _run_with_fake_cli(self, model: str, base_url):
        """Run one CLI call with the subprocess and the proxy both stubbed."""
        captured = {}

        def fake_run(command, **kwargs):
            captured["command"] = command
            captured["env"] = kwargs["env"]
            return SimpleNamespace(
                returncode=0, stdout=json.dumps(_cli_body()), stderr=""
            )

        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_run),
            patch.object(pxpipe, "base_url", side_effect=base_url) as proxy,
        ):
            claude_code._run_cli({"messages": [{"role": "user", "content": "hi"}]}, model)
        return captured, proxy

    def test_the_efficient_route_asks_the_cli_for_fable_through_the_proxy(self) -> None:
        # `-efficient` is Breadboard's name for the route, and the CLI would
        # reject it as a model. What reaches Anthropic is plain Fable 5; the only
        # difference is the loopback proxy that images the bulk on the way.
        captured, proxy = self._run_with_fake_cli(
            "claude-fable-5-efficient", lambda: "http://127.0.0.1:47821"
        )
        command = captured["command"]
        self.assertEqual(command[command.index("--model") + 1], "claude-fable-5")
        self.assertEqual(captured["env"]["ANTHROPIC_BASE_URL"], "http://127.0.0.1:47821")
        proxy.assert_called_once()

    def test_the_plain_model_never_touches_the_proxy(self) -> None:
        # Imaging is lossy for long exact strings in old context, so the plain id
        # has to stay a way to reach Fable with none of it — including when the
        # proxy happens to be running for the other model.
        captured, proxy = self._run_with_fake_cli("claude-fable-5", lambda: "unused")
        command = captured["command"]
        self.assertEqual(command[command.index("--model") + 1], "claude-fable-5")
        self.assertEqual(
            captured["env"].get("ANTHROPIC_BASE_URL"),
            os.environ.get("ANTHROPIC_BASE_URL"),
        )
        proxy.assert_not_called()

    def test_a_proxy_that_cannot_start_is_the_answer_rather_than_a_wrong_one(self) -> None:
        # Falling back to the direct route would silently bill full price for a
        # model chosen to avoid it, so the refusal is reported instead.
        with self.assertRaises(ProviderError) as raised:
            self._run_with_fake_cli(
                "claude-fable-5-efficient",
                lambda: (_ for _ in ()).throw(ProviderError("proxy down")),
            )
        self.assertIn("proxy down", str(raised.exception))


if __name__ == "__main__":
    unittest.main()


class NativeFunctionCallTests(unittest.TestCase):
    """A Breadboard function requested as a native CLI tool call is used as is."""

    FUNCTIONS = frozenset({"garden_list", "garden_search"})

    @staticmethod
    def _frames(*names: str, refused: bool = True) -> str:
        lines = [json.dumps({"type": "system", "subtype": "init"})]
        for index, name in enumerate(names):
            lines.append(json.dumps({"type": "assistant", "message": {
                "id": "msg_1",
                "usage": {"input_tokens": 2, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 100, "output_tokens": 18},
                "content": [{"type": "tool_use", "id": f"tu_{index}", "name": name, "input": {"q": name}}],
            }}))
        if refused:
            lines.append(json.dumps({"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": f"tu_{index}",
                 "content": f"<tool_use_error>Error: No such tool available: {name}</tool_use_error>"}
                for index, name in enumerate(names)
            ]}}))
        return "\n".join(lines) + "\n"

    def test_refused_native_call_becomes_the_tool_call(self) -> None:
        body = claude_code._parse_cli_result(self._frames("garden_list", "garden_search"), "", 0, self.FUNCTIONS)
        self.assertEqual(body["structured_output"]["tool_calls"], [
            {"name": "garden_list", "arguments": {"q": "garden_list"}},
            {"name": "garden_search", "arguments": {"q": "garden_search"}},
        ])
        usage = claude_code._usage(body)
        self.assertEqual(usage["prompt_tokens"], 1002)
        self.assertEqual(usage["prompt_tokens_details"]["cached_tokens"], 900)

    def test_unknown_or_unrefused_native_call_is_not_accepted(self) -> None:
        for stdout in (self._frames("delete_everything"), self._frames("garden_list", refused=False)):
            with self.assertRaises(claude_code.ProviderError):
                claude_code._parse_cli_result(stdout, "", 0, self.FUNCTIONS)
        with self.assertRaises(claude_code.ProviderError):
            claude_code._parse_cli_result(self._frames("garden_list"), "", 0, frozenset())

    def test_refusal_frame_names_only_refused_tools(self) -> None:
        line = self._frames("garden_list").splitlines()[-1]
        self.assertEqual(claude_code._refused_native_tools(line), frozenset({"garden_list"}))
        self.assertEqual(claude_code._refused_native_tools('{"type":"assistant"}'), frozenset())
