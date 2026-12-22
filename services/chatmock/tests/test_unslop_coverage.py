from __future__ import annotations

"""Does unslop actually reach every model, and every request?

Two separate questions, answered separately:

  * Model coverage — the skill is appended to the final-answer *system* string
    inside the council, so it is model-independent by construction. These tests
    prove it for every provider in the catalog and prove each provider family's
    transport really puts that system text on the wire.

  * Request coverage — the council (and therefore unslop) declines any request
    that carries tools. Hermes sends its Breadboard toolset on every turn, so
    the Terminal/Garden/Quartz surfaces need the passthrough to attach it.
    Exercise the current dashboard prompt and both HTTP routes as well as the
    helpers, so identity edits and provider routing cannot silently bypass it.
"""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import os

from chatmock.council.gateway import council_bypass_reason
from chatmock.council.ledger import JsonlCouncilLedger
from chatmock.council.policy import CouncilConfig
from chatmock.council.runtime import CouncilRuntime
from chatmock.council.types import CouncilInput
from chatmock.council.unslop import (
    BREADBOARD_UI_SYSTEM_MARKER,
    maybe_unslop_instructions,
    maybe_unslop_messages,
)
from chatmock.providers import anthropic, claude_code, openai_compatible
from chatmock.providers.catalog import iter_provider_specs
from chatmock.providers.store import ResolvedCredentials
from chatmock.providers.types import ModelCall

MARKER = "UNSLOP_SKILL_MARKER"
EXPLANATION_RULE = "70% of the way to ASD-STE100"
CHAT_CORE = (Path(__file__).resolve().parents[3] / "hermes-config" / "system" / "chat-core.md").read_text(encoding="utf-8")


class _CapturingRouter:
    """Duck-typed ProviderRouter that records every ModelCall."""

    def __init__(self) -> None:
        self.calls: list[ModelCall] = []

    def effective_model(self, model: str) -> str:
        return model

    def call_model(self, call: ModelCall) -> str:
        self.calls.append(call)
        return "answer"


def _credentials(provider_id: str) -> ResolvedCredentials:
    return ResolvedCredentials(
        provider_id=provider_id,
        api_key="test-key",
        base_url="https://example.invalid/v1",
        usable=True,
        reason=None,
    )


class UnslopModelCoverageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.skill_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.skill_dir.cleanup)
        (Path(self.skill_dir.name) / "SKILL.md").write_text(
            f"# Unslop\n{MARKER}: remove the signs of AI writing.",
            encoding="utf-8",
        )
        (Path(self.skill_dir.name) / "references").mkdir()
        self._reset_cache()
        self._env = patch.dict(
            os.environ,
            # These tests follow the skill text to every provider and route, so
            # they pin chat to the full skill; chat's default is the compact
            # block (see test_council's UnslopIntegrationTests).
            {"ENABLE_UNSLOP": "true", "UNSLOP_SKILL_DIR": self.skill_dir.name, "UNSLOP_COMPACT_CHAT": "false"},
        )
        self._env.start()
        self.addCleanup(self._env.stop)
        self.addCleanup(self._reset_cache)

    @staticmethod
    def _reset_cache() -> None:
        from chatmock.council import unslop as unslop_module

        unslop_module.reset_directive_cache()

    def _answer_with(self, model: str) -> ModelCall:
        router = _CapturingRouter()
        runtime = CouncilRuntime(
            config=CouncilConfig(council_models=[model], chairman_model=model),
            router=router,
            ledger=JsonlCouncilLedger(self.tmp.name),
        )
        runtime.run(
            CouncilInput(
                messages=[{"role": "user", "content": "explain entropy"}],
                requested_model=model,
            )
        )
        self.assertEqual(len(router.calls), 1, f"{model}: expected one final call")
        return router.calls[0]

    def test_the_skill_is_attached_for_a_model_from_every_provider(self) -> None:
        # One representative model per catalog provider, plus the bare ChatGPT
        # default that carries no provider prefix.
        models = ["gpt-5.1"]
        for spec in iter_provider_specs():
            suggested = getattr(spec, "suggested_models", ()) or ()
            if suggested:
                models.append(f"{spec.id}/{suggested[0]}")
        self.assertGreater(len(models), 5, "catalog produced too few models to be a real sweep")

        for model in models:
            with self.subTest(model=model):
                call = self._answer_with(model)
                self.assertIn(MARKER, call.system or "", f"{model} lost the unslop skill")
                self.assertIn(EXPLANATION_RULE, call.system or "", f"{model} lost the explanation rule")

    def test_claude_subscription_models_are_covered_too(self) -> None:
        call = self._answer_with("cliproxy/claude-opus-5")
        self.assertIn(MARKER, call.system or "")


class UnslopTransportCoverageTests(unittest.TestCase):
    """Each provider family must put the unslopped system text on the wire."""

    def _call(self, system: str) -> ModelCall:
        return ModelCall(
            model="test-model",
            messages=[{"role": "user", "content": "hi"}],
            system=system,
        )

    def test_openai_compatible_sends_it_as_a_system_message(self) -> None:
        captured: dict = {}

        def fake_request(credentials, payload, upstream_model, *, stream):
            captured["payload"] = payload
            return SimpleNamespace(
                status_code=200,
                json=lambda: {"choices": [{"message": {"content": "ok"}}]},
            )

        with patch.object(openai_compatible, "request_chat", side_effect=fake_request):
            openai_compatible.call_model(
                self._call(f"policy\n{MARKER}"), _credentials("openrouter"), "test-model"
            )
        systems = [
            m for m in captured["payload"]["messages"] if m.get("role") == "system"
        ]
        self.assertTrue(systems)
        self.assertIn(MARKER, systems[0]["content"])

    def test_anthropic_sends_it_as_a_system_message(self) -> None:
        captured: dict = {}

        def fake_request(credentials, payload, upstream_model, *, stream):
            captured["payload"] = payload
            return SimpleNamespace(
                status_code=200,
                json=lambda: {"choices": [{"message": {"content": "ok"}}]},
            )

        with patch.object(anthropic, "request_chat", side_effect=fake_request):
            anthropic.call_model(
                self._call(f"policy\n{MARKER}"), _credentials("anthropic"), "claude-x"
            )
        systems = [
            m for m in captured["payload"]["messages"] if m.get("role") == "system"
        ]
        self.assertTrue(systems)
        self.assertIn(MARKER, systems[0]["content"])

    def test_claude_code_sends_it_in_the_cached_system_prompt(self) -> None:
        captured: dict = {}

        def fake_launch(command, **kwargs):
            prompt = command[command.index("--system-prompt-file") + 1]
            with open(prompt, encoding="utf-8") as handle:
                captured["system"] = handle.read()
            captured["input"] = kwargs["input"]
            return SimpleNamespace(
                returncode=0,
                stdout=json.dumps(
                    {
                        "type": "result",
                        "is_error": False,
                        "result": "ok",
                        "structured_output": {"content": "ok", "tool_calls": []},
                    }
                ),
                stderr="",
            )

        with (
            patch.object(claude_code, "_claude_executable", return_value="claude"),
            patch.object(claude_code, "_launch", side_effect=fake_launch),
        ):
            claude_code.call_model(
                self._call(f"policy\n{MARKER}"), _credentials("cliproxy"), "claude-opus-5"
            )
        # The system message rides in the CLI's system prompt, which the
        # provider caches, and is not repeated in the conversation.
        self.assertIn(MARKER, captured["system"])
        self.assertNotIn(MARKER, captured["input"])


class UnslopRequestCoverageTests(unittest.TestCase):
    """Tool-carrying requests never reach the council, so the passthrough has to
    attach the skill itself."""

    def setUp(self) -> None:
        self.skill_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.skill_dir.cleanup)
        (Path(self.skill_dir.name) / "SKILL.md").write_text(
            f"# Unslop\n{MARKER}", encoding="utf-8"
        )
        (Path(self.skill_dir.name) / "references").mkdir()
        UnslopModelCoverageTests._reset_cache()
        self._env = patch.dict(
            os.environ,
            # These tests follow the skill text to every provider and route, so
            # they pin chat to the full skill; chat's default is the compact
            # block (see test_council's UnslopIntegrationTests).
            {"ENABLE_UNSLOP": "true", "UNSLOP_SKILL_DIR": self.skill_dir.name, "UNSLOP_COMPACT_CHAT": "false"},
        )
        self._env.start()
        self.addCleanup(self._env.stop)
        self.addCleanup(UnslopModelCoverageTests._reset_cache)

    @staticmethod
    def _hermes_turn(**payload):
        messages = [
            {
                "role": "system",
                "content": f"{BREADBOARD_UI_SYSTEM_MARKER} Use only the Breadboard tools.",
            },
            {"role": "user", "content": "what's my name?"},
        ]
        request = {
            "tools": [{"type": "function", "function": {"name": "garden_search"}}],
            **payload,
        }
        return messages, request

    def test_a_tool_carrying_turn_bypasses_the_council_entirely(self) -> None:
        messages, payload = self._hermes_turn()
        self.assertEqual(
            council_bypass_reason(payload, messages), "function/tool calling request"
        )

    def test_a_plain_chat_turn_still_reaches_the_council(self) -> None:
        self.assertIsNone(council_bypass_reason({}, [{"role": "user", "content": "hi"}]))

    def test_the_bypassed_hermes_turn_still_gets_the_skill(self) -> None:
        messages, payload = self._hermes_turn()
        updated = maybe_unslop_messages(messages, payload)
        self.assertIsNot(updated, messages)
        self.assertIn(MARKER, updated[0]["content"])
        # The user turn and the caller's list are untouched.
        self.assertEqual(updated[1], messages[1])
        self.assertNotIn(MARKER, messages[0]["content"])

    def test_it_is_attached_once_even_if_the_turn_is_processed_twice(self) -> None:
        messages, payload = self._hermes_turn()
        once = maybe_unslop_messages(messages, payload)
        twice = maybe_unslop_messages(once, payload)
        self.assertIs(twice, once)

    def test_current_chat_prompt_gets_defaults_without_a_personal_profile(self) -> None:
        self.assertFalse((Path(self.skill_dir.name) / "references" / "style-profile.md").exists())
        messages = [{"role": "system", "content": CHAT_CORE}, {"role": "user", "content": "Explain entropy."}]
        for system in (maybe_unslop_messages(messages, {"tools": [{}]})[0]["content"], maybe_unslop_instructions(CHAT_CORE, {"tools": [{}]})):
            self.assertIn(MARKER, system)
            self.assertIn(EXPLANATION_RULE, system)

    def test_chat_and_responses_explain_before_naming_in_both_style_modes(self) -> None:
        profile = Path(self.skill_dir.name) / "references" / "style-profile.md"
        profile.write_text("VOICE_OVERRIDE: dry humor.", encoding="utf-8")
        messages, payload = self._hermes_turn()
        for compact in ("true", "false"):
            with self.subTest(compact=compact), patch.dict(os.environ, {"UNSLOP_COMPACT_CHAT": compact}):
                chat = maybe_unslop_messages(messages, payload)[0]["content"]
                responses = maybe_unslop_instructions(messages[0]["content"], payload)
                self.assertEqual(chat, responses)
                self.assertEqual(chat.count("ordinary words before naming"), 1)
                self.assertEqual(chat.count(EXPLANATION_RULE), 1)
                self.assertIn("re-explain a familiar idea", chat)
                self.assertNotIn("without defining them again", chat)
                self.assertIn("Never invent a cause", chat)
                self.assertIn("VOICE_OVERRIDE", chat)
                self.assertNotIn("Keep the request's language, structure and roughly its length", chat)
                self.assertIn("When revising", chat)
                self.assertIn("Keep the writer's voice", chat)
                if compact == "true":
                    self.assertIn("quotations, citations and uncertainty", chat)
                    self.assertIn("Keep wording that already works", chat)
                self.assertEqual(MARKER in chat, compact == "false")

    def test_saved_profile_and_reverting_to_defaults_reach_the_next_turn(self) -> None:
        profile = Path(self.skill_dir.name) / "references" / "style-profile.md"
        profile.write_text("PERSONAL_VOICE: short sentences, dry humor.", encoding="utf-8")
        styled = maybe_unslop_instructions(CHAT_CORE, {})
        self.assertIn(MARKER, styled)
        self.assertIn("PERSONAL_VOICE", styled)
        self.assertIn(EXPLANATION_RULE, styled)
        profile.unlink()
        reverted = maybe_unslop_instructions(CHAT_CORE, {})
        self.assertIn(MARKER, reverted)
        self.assertNotIn("PERSONAL_VOICE", reverted)
        self.assertIn(EXPLANATION_RULE, reverted)

    def test_responses_input_system_messages_are_recognized_without_changing_history(self) -> None:
        for role in ("system", "developer"):
            payload = {"input": [{"type": "message", "role": role, "content": [{"type": "input_text", "text": CHAT_CORE}]}]}
            before = json.dumps(payload)
            updated = maybe_unslop_instructions(None, payload)
            self.assertIn(MARKER, updated)
            self.assertEqual(json.dumps(payload), before)
            self.assertEqual(maybe_unslop_instructions(updated, payload), updated)
        for role in ("user", "assistant", "tool"):
            self.assertIsNone(maybe_unslop_instructions(None, {"input": [{"role": role, "content": CHAT_CORE}]}))

    def test_existing_directive_in_an_earlier_system_message_is_not_duplicated(self) -> None:
        messages, payload = self._hermes_turn()
        once = maybe_unslop_messages(messages, payload)
        with_later_policy = [*once, {"role": "developer", "content": "Use the selected language."}]
        self.assertIs(maybe_unslop_messages(with_later_policy, payload), with_later_policy)

    def test_plain_text_response_format_still_gets_the_default_style(self) -> None:
        messages, payload = self._hermes_turn(response_format={"type": "text"})
        self.assertIn(MARKER, maybe_unslop_messages(messages, payload)[0]["content"])

    def test_editor_prose_keeps_its_json_contract_and_gets_style(self) -> None:
        messages, payload = self._hermes_turn(taskType="small_revision", response_format={"type": "json_object"})
        before = json.dumps(payload)
        updated = maybe_unslop_messages(messages, payload)
        self.assertIn("=== UNSLOP:", updated[0]["content"])
        self.assertIn("user-facing prose string values", updated[0]["content"])
        self.assertIn(EXPLANATION_RULE, updated[0]["content"])
        self.assertEqual(json.dumps(payload), before)
        for choice in ("required", {"type": "function", "function": {"name": "emit"}}):
            self.assertIs(maybe_unslop_messages(messages, {**payload, "tool_choice": choice}), messages)
        for task in ("metadata_generation", "source_map", None):
            self.assertIs(maybe_unslop_messages(messages, {**payload, "taskType": task}), messages)

    def test_screen_aware_voice_drafts_receive_the_same_default_style(self) -> None:
        source = (Path(__file__).resolve().parents[3] / "dashboard" / "src" / "lib" / "speech" / "dictation-reply.ts").read_text(encoding="utf-8")
        # Use the actual instructions, not a copy of the gateway's marker.
        instructions = source.split("export const DICTATION_REPLY_INSTRUCTIONS = [", 1)[1].split("].join", 1)[0]
        self.assertIn(MARKER, maybe_unslop_instructions(instructions, {}))

    def test_non_breadboard_callers_are_left_alone(self) -> None:
        messages = [
            {"role": "system", "content": "You are a helpful assistant."},
            {"role": "user", "content": "hi"},
        ]
        self.assertIs(maybe_unslop_messages(messages, {"tools": [{}]}), messages)

    def test_machine_readable_turns_are_left_alone(self) -> None:
        messages, forced = self._hermes_turn(
            tool_choice={"type": "function", "function": {"name": "emit"}}
        )
        self.assertIs(maybe_unslop_messages(messages, forced), messages)

        messages, schema = self._hermes_turn(
            response_format={"type": "json_schema", "json_schema": {"name": "x"}}
        )
        self.assertIs(maybe_unslop_messages(messages, schema), messages)

        messages, structured = self._hermes_turn(task_type="source_map")
        self.assertIs(maybe_unslop_messages(messages, structured), messages)

    def test_the_responses_passthrough_is_covered_too(self) -> None:
        instructions = f"{BREADBOARD_UI_SYSTEM_MARKER} Answer from the garden."
        updated = maybe_unslop_instructions(instructions, {"tools": [{}]})
        self.assertIn(MARKER, updated)
        self.assertIs(
            maybe_unslop_instructions("You are someone else.", {"tools": [{}]}),
            "You are someone else.",
        )

    def test_responses_json_format_does_not_inject_prose_instructions(self) -> None:
        instructions = f"{BREADBOARD_UI_SYSTEM_MARKER} Return the required JSON."
        for output_format in ({"type": "json_object"}, {"type": "json_schema", "name": "teaching_edits", "strict": True}):
            with self.subTest(format=output_format["type"]):
                self.assertIs(maybe_unslop_instructions(instructions, {"text": {"format": output_format}}), instructions)

    def test_disabling_unslop_turns_the_passthrough_off(self) -> None:
        messages, payload = self._hermes_turn()
        with patch.dict(os.environ, {"ENABLE_UNSLOP": "false"}):
            UnslopModelCoverageTests._reset_cache()
            self.assertIs(maybe_unslop_messages(messages, payload), messages)

    def test_http_routes_deliver_default_and_personal_tone_to_each_provider_path(self) -> None:
        from chatmock.app import create_app
        from chatmock.providers import dispatch
        from flask import jsonify

        # Keep settings and logs isolated; only the final upstream transport is
        # stubbed. Routing, council bypass and Responses translation are real.
        with patch.dict(os.environ, {
            "CHATMOCK_PROVIDERS_FILE": str(Path(self.skill_dir.name) / "providers.json"),
            "CHATMOCK_MODEL_TELEMETRY_FILE": str(Path(self.skill_dir.name) / "routing.jsonl"),
            "CHATMOCK_FAILOVER_FILE": str(Path(self.skill_dir.name) / "failover.json"),
            "CHATMOCK_MODEL_DISCOVERY": "0",
            "ENABLE_COUNCIL": "true",
        }):
            app = create_app()
            client = app.test_client()
            profile = Path(self.skill_dir.name) / "references" / "style-profile.md"
            captured = []

            def external(_resolved, payload, **_kwargs):
                captured.append(json.dumps(payload))
                return jsonify({"choices": [{"message": {"role": "assistant", "content": "Answer"}, "finish_reason": "stop"}]})

            def chatgpt(payload, **_kwargs):
                captured.append(json.dumps(payload))
                # End at the dispatch boundary without requiring credentials.
                return None, jsonify({"captured": True})

            with patch.object(dispatch, "chat_completion_response", side_effect=external), patch(
                "chatmock.routes_openai.start_upstream_raw_request", side_effect=chatgpt
            ):
                for personal in (False, True):
                    if personal:
                        profile.write_text("PERSONAL_VOICE: short sentences.", encoding="utf-8")
                    for model in ("gpt-5.6-sol", "anthropic/claude-opus-4-5", "openai/gpt-5.5"):
                        for location in ("instructions", "input"):
                            for task_type, expected in ((None, True), ("page_assistant_answer", True), ("metadata_generation", False)):
                                with self.subTest(personal=personal, model=model, location=location, task_type=task_type):
                                    body = {"model": model, "input": "Explain entropy.", "tools": [{"type": "function", "name": "lookup", "parameters": {"type": "object", "properties": {}}}]}
                                    if location == "instructions":
                                        body["instructions"] = CHAT_CORE + "\nModel: {{BREADBOARD_CHATMOCK_RESOLVED_MODEL}}"
                                    else:
                                        body["input"] = [{"type": "message", "role": "developer", "content": CHAT_CORE}, {"type": "message", "role": "user", "content": "Explain entropy."}]
                                    if task_type:
                                        body["taskType"] = task_type
                                    captured.clear()
                                    result = client.post("/v1/responses", json=body)
                                    self.assertEqual(result.status_code, 200, result.get_data(as_text=True))
                                    self.assertEqual(len(captured), 1)
                                    self.assertEqual("=== UNSLOP:" in captured[0], expected)
                                    self.assertEqual(EXPLANATION_RULE in captured[0], expected)
                                    self.assertEqual("PERSONAL_VOICE" in captured[0], expected and personal)
                                    if model == "gpt-5.6-sol" and location == "instructions":
                                        self.assertIn("Model: gpt-5.6-sol", captured[0])
                                        self.assertNotIn("{{BREADBOARD_CHATMOCK_RESOLVED_MODEL}}", captured[0])
                    captured.clear()
                    result = client.post("/v1/chat/completions", json={
                        "model": "anthropic/claude-opus-4-5",
                        "messages": [{"role": "system", "content": CHAT_CORE}, {"role": "user", "content": "Explain entropy."}],
                        "tools": [{"type": "function", "function": {"name": "lookup"}}],
                    })
                    self.assertEqual(result.status_code, 200)
                    self.assertEqual(len(captured), 1)
                    self.assertIn(MARKER, captured[0])
                    self.assertIn(EXPLANATION_RULE, captured[0])
                    self.assertEqual("PERSONAL_VOICE" in captured[0], personal)


if __name__ == "__main__":
    unittest.main()
