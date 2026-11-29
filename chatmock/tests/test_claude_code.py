from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from chatmock.providers import claude_code, dispatch, openai_compatible, pxpipe
from chatmock.providers.catalog import provider_spec
from chatmock.providers.registry import resolve_model
from chatmock.providers.store import ResolvedCredentials
from chatmock.providers.types import ProviderError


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
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": directory}))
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
        ):
            with self.assertRaises(claude_code.ProviderError) as caught:
                claude_code._run_cli({"messages": []}, "claude-sonnet-5")

        # The message is the assistant's answer, so it must say what the limit
        # was rather than leave "timed out" to be read as a dead end.
        self.assertIn("300 seconds", str(caught.exception))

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
        self.assertIn('"choices":[]', frames[0].decode("utf-8"))
        self.assertIn('"content":"finished"', text)
        self.assertTrue(text.endswith("data: [DONE]\n\n"))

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
