import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import requests

from chatmock.app import create_app
from chatmock.council.policy import CouncilConfig
from chatmock.council.runtime import CouncilRuntime
from chatmock.council.types import CouncilInput
from chatmock.providers import local_qwen, registry, store
from chatmock.providers.types import ProviderError


def reply(body, status=200):
    response = requests.Response()
    response.status_code = status
    response._content = json.dumps(body).encode()
    response._content_consumed = True
    return response


class LocalQwenTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, {
            "CHATGPT_LOCAL_HOME": tmp.name,
            "CHATMOCK_PROVIDERS_FILE": str(self.root / "providers.json"),
            "COUNCIL_LEDGER_DIR": tmp.name,
            "CHATMOCK_MODEL_DISCOVERY": "0",
            "CHATMOCK_DEFAULT_MODEL": "gpt-6-luna",
        }))
        self.weights = self.root / "Qwen3.5-4B-Q4_K_M.gguf"
        self.weights.touch()
        (self.root / "local-qwen.json").write_text(json.dumps({
            "modelPath": str(self.weights), "port": 18081,
        }))
        self.base = "http://127.0.0.1:18081/v1"
        self.props = {
            "model_path": str(self.weights), "model_alias": local_qwen.ALIAS,
            "default_generation_settings": {"n_ctx": 65536},
        }
        store.upsert_provider("custom", base_url=self.base, models=[local_qwen.ALIAS])
        store.set_chat_model(local_qwen.MODEL)
        self.client = create_app().test_client()
        self.http = self.enterContext(patch.object(requests.Session, "request"))

    def test_scoped_to_local_model_even_when_default_is_a_cloud_model(self):
        for requested in ("chat", local_qwen.MODEL, local_qwen.ALIAS, "CUSTOM/QWEN3.5-4B"):
            self.assertEqual(registry.resolve_model(requested).public_model, local_qwen.MODEL)
            self.assertIsNone(registry.default_fallback(requested))
        self.assertEqual(registry.default_fallback("custom/other").public_model, "gpt-6-luna")

    def test_live_context_is_per_slot_not_catalog_or_training_limit(self):
        for size in (32768, 65536):
            self.props["default_generation_settings"]["n_ctx"] = size
            self.http.return_value = reply(self.props)
            response = self.client.get("/v1/models/" + local_qwen.MODEL)
            self.assertEqual(response.get_json()["context_length"], size)

    def test_no_replay_for_errors_including_stream_and_responses(self):
        for endpoint, body in (
            ("chat/completions", {"messages": [{"role": "user", "content": "test"}],
                                  "tools": [{"type": "function", "function": {"name": "check"}}],
                                  "stream": True}),
            ("completions", {"prompt": "test"}),
            ("responses", {"input": "test"}),
        ):
            for status in (400, 500, 503):
                self.http.reset_mock()
                self.http.side_effect = [reply(self.props), reply({"error": {"message": "failed"}}, status)]
                response = self.client.post("/v1/" + endpoint, json={
                    "model": "chat", "allow_model_fallback": True, **body,
                })
                self.assertGreaterEqual(response.status_code, 400)
                self.assertEqual(response.headers.get("x-should-retry"), "false")
                self.assertNotEqual(response.headers.get("X-ChatMock-Failover"), "true")
                self.assertEqual(self.http.call_count, 2)
                self.assertEqual(self.http.call_args.args[1], self.base + "/chat/completions")
                self.assertFalse(self.http.call_args.kwargs["allow_redirects"])

    def test_wrong_model_redirect_and_missing_drive_never_get_prompt(self):
        for bad in (reply({**self.props, "model_path": "old.gguf"}),
                    reply({**self.props, "model_alias": "older"}), reply({}, 302)):
            self.http.return_value = bad
            self.assertEqual(self.client.get("/v1/models/" + local_qwen.MODEL).status_code, 503)
        self.weights.unlink()
        self.http.reset_mock()
        response = self.client.post("/v1/completions", json={"model": local_qwen.ALIAS, "prompt": "test"})
        self.assertGreaterEqual(response.status_code, 400)
        self.http.assert_not_called()

    def test_cold_start_polls_readiness_then_sends_once(self):
        self.http.side_effect = [
            reply({}, 503), reply(self.props),
            reply({"model": local_qwen.ALIAS, "choices": [{"message": {"content": "yes"}}]}),
        ]
        with patch.object(local_qwen.time, "sleep"):
            response = self.client.post("/v1/completions", json={"model": local_qwen.MODEL, "prompt": "test"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual([c.args[0].lower() for c in self.http.call_args_list], ["get", "get", "post"])
        self.assertEqual(response.headers["X-ChatMock-Failover"], "false")

    def test_council_cannot_substitute_its_bench_on_disabled_provider(self):
        store.upsert_provider("custom", enabled=False)
        runtime = CouncilRuntime(config=CouncilConfig(ledger_dir=str(self.root)))
        task = CouncilInput(messages=[], requested_model=local_qwen.MODEL)
        self.assertEqual(runtime._model_for_call("gpt-6-luna", task), local_qwen.MODEL)
        with self.assertRaises(ProviderError):
            runtime.router.call_model(local_qwen_call())
        self.http.assert_not_called()


def local_qwen_call():
    from chatmock.providers.types import ModelCall
    return ModelCall(model=local_qwen.MODEL, messages=[])
