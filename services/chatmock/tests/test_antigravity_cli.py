import json
import os
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from chatmock.providers import antigravity_cli as agy
from chatmock.providers import discovery, dispatch, registry
from chatmock.providers.catalog import provider_spec
from chatmock.providers.types import ProviderError

# A stand-in for the official CLI, speaking the documented headless protocol
# (antigravity.google/docs/cli/headless): one stream-json user line on stdin;
# init, step_update text deltas and one result on stdout; diagnostics on stderr.
FAKE_AGY = textwrap.dedent(
    r'''
    import json, os, sys
    args = sys.argv[1:]
    with open(os.environ["FAKE_AGY_LOG"], "a", encoding="utf-8") as log:
        log.write(json.dumps(args) + "\n")
    with open(os.environ["FAKE_AGY_LOG"] + ".auto-update", "a", encoding="utf-8") as log:
        log.write(os.environ.get("AGY_CLI_DISABLE_AUTO_UPDATE", "<unset>") + "\n")
    if args[:1] == ["update"]:
        print("You are already on the latest version.")
        sys.exit(0)
    if args[:1] == ["models"]:
        print("gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)")
        print("gemini-4-neon-high   Gemini 4 Neon (High)")
        print("gemini-3.8-flash-medium  Gemini 3.8 Flash (Medium)")
        sys.exit(0)
    mode = os.environ.get("FAKE_AGY_MODE", "ok")
    if mode == "signed_out":
        sys.stderr.write("authentication required\n"); sys.exit(1)
    request = json.loads(sys.stdin.readline())
    prompt = request["message"]["content"][0]["text"]
    with open(os.environ["FAKE_AGY_LOG"], "a", encoding="utf-8") as log:
        log.write(json.dumps({"prompt": prompt}) + "\n")
    out = lambda e: (sys.stdout.write(json.dumps(e) + "\n"), sys.stdout.flush())
    out({"event": "init", "conversation_id": "c1", "init": {"cwd": os.getcwd()}})
    if mode == "suspended":
        out({"event": "result", "result": {"status": "ERROR", "error": {"message": "This service has been disabled in this account for violation of Terms of Service."}}})
        sys.exit(1)
    for piece in ("Hello", " from Neon"):
        out({"event": "step_update", "step_update": {"step_type": "agent_response", "state": "ACTIVE", "text_delta": piece}})
    out({"event": "result", "result": {"status": "SUCCESS", "response": "Hello from Neon", "usage": {"input_tokens": 7, "output_tokens": 3, "total_tokens": 10}}})
    '''
)


class AntigravityCliTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        (root / "fake_agy.py").write_text(FAKE_AGY, encoding="utf-8")
        if os.name == "nt":
            binary = root / "agy.cmd"
            binary.write_text(f'@"{sys.executable}" "{root / "fake_agy.py"}" %*\n', encoding="utf-8")
        else:
            binary = root / "agy"
            binary.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{root / "fake_agy.py"}" "$@"\n', encoding="utf-8")
            binary.chmod(0o755)
        self.log = root / "calls.log"
        self.env = mock.patch.dict(
            os.environ,
            {"CHATMOCK_AGY_BINARY": str(binary), "FAKE_AGY_LOG": str(self.log), "FAKE_AGY_MODE": "ok", "CHATMOCK_HOME": str(root / "home")},
        )
        self.env.start()
        agy._models_cache = None
        # Updates are covered by their own test; elsewhere they would race the
        # call log from a background thread.
        agy._last_update = time.monotonic()

    def tearDown(self):
        self.env.stop()
        agy._models_cache = None
        agy._last_update = None
        self.dir.cleanup()

    def calls(self):
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def test_models_come_from_agy_and_replace_the_proxy_gemini_ids(self):
        self.assertEqual(agy.available_models(), ["gemini-4-neon-xhigh", "gemini-4-neon-high", "gemini-3.8-flash-medium"])
        record = mock.Mock(models=["gemini-3.1-flash-lite", "kimi-k3"])
        with mock.patch.object(registry.store, "is_configured", side_effect=lambda spec: spec.id == "cliproxy"), \
             mock.patch.object(registry.store, "provider_record", return_value=record), \
             mock.patch.object(discovery, "discovered_models_for", return_value=[]):
            ids = registry.external_model_ids()
        self.assertIn("cliproxy/gemini-4-neon-high", ids)
        self.assertIn("cliproxy/kimi-k3", ids)
        self.assertNotIn("cliproxy/gemini-3.1-flash-lite", ids)

    def test_legacy_ids_and_efforts_map_to_agy_slugs(self):
        agy.available_models()
        self.assertEqual(agy.resolve_slug("gemini-4-neon"), "gemini-4-neon-high")
        self.assertEqual(agy.resolve_slug("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh")
        self.assertEqual(agy.resolve_slug("gemini-4-neon-high", "xhigh"), "gemini-4-neon-xhigh")
        self.assertEqual(agy.resolve_slug("gemini-3.5-flash-lite"), "gemini-3.8-flash-medium")

    def test_dispatch_routes_gemini_to_the_official_cli(self):
        spec = provider_spec("cliproxy")
        self.assertIs(dispatch._client_for_model(spec, "gemini-4-neon-high"), agy)
        self.assertIsNot(dispatch._client_for_model(spec, "kimi-k3"), agy)

    def test_a_turn_runs_agy_headless_without_breadboard_tools(self):
        tools = [{"type": "function", "function": {"name": "web_search", "parameters": {}}}]
        body = {"messages": [{"role": "system", "content": "Be brief."}, {"role": "user", "content": "hi"}], "tools": tools}
        agy.available_models()
        self.log.unlink()
        response = agy.request_chat(None, body, "gemini-4-neon-high", stream=False)
        choice = response.json()["choices"][0]
        self.assertEqual(choice["message"]["content"], "Hello from Neon")
        self.assertEqual(choice["finish_reason"], "stop")
        self.assertEqual(response.json()["usage"]["total_tokens"], 10)
        argv, sent = self.calls()[0], self.calls()[1]["prompt"]
        self.assertNotIn("-p", argv)  # agy reads -p's value as the prompt
        self.assertEqual(argv[argv.index("--input-format") + 1], "stream-json")
        self.assertIn("--model", argv)
        self.assertEqual(argv[argv.index("--model") + 1], "gemini-4-neon-high")
        self.assertNotIn("--dangerously-skip-permissions", argv)
        self.assertIn("Be brief.", sent)
        self.assertNotIn("web_search", sent)  # the tool manifest is never handed over

    def test_streaming_relays_the_agents_text(self):
        response = agy.request_chat(None, {"messages": [{"role": "user", "content": "hi"}]}, "gemini-4-neon-high", stream=True)
        text = b"".join(response.iter_content(None))
        contents = [
            json.loads(line[6:])["choices"][0]["delta"].get("content")
            for line in text.split(b"\n\n")
            if line.startswith(b"data: {")
        ]
        self.assertEqual("".join(c for c in contents if c), "Hello from Neon")
        self.assertTrue(text.rstrip().endswith(b"data: [DONE]"))

    def test_refusals_are_named(self):
        os.environ["FAKE_AGY_MODE"] = "signed_out"
        with self.assertRaises(ProviderError) as signed_out:
            agy.request_chat(None, {"messages": [{"role": "user", "content": "hi"}]}, "gemini-4-neon-high", stream=False)
        self.assertEqual(signed_out.exception.code, "antigravity_signed_out")
        os.environ["FAKE_AGY_MODE"] = "suspended"
        with self.assertRaises(ProviderError) as suspended:
            agy.request_chat(None, {"messages": [{"role": "user", "content": "hi"}]}, "gemini-4-neon-high", stream=True)
        self.assertEqual(suspended.exception.code, "antigravity_suspended")
        with self.assertRaises(ProviderError) as images:
            agy.request_chat(None, {"messages": [{"role": "user", "content": "draw"}]}, "gemini-3.1-flash-image", stream=False)
        self.assertEqual(images.exception.code, "antigravity_no_images")

    def test_agy_never_starts_its_own_updater_and_is_updated_hidden_instead(self):
        # agy's detached self-updater flashed a terminal window on Windows;
        # every copy Breadboard starts must have it switched off.
        agy._last_update = None
        agy.available_models()
        agy.request_chat(None, {"messages": [{"role": "user", "content": "hi"}]}, "gemini-4-neon-high", stream=False)
        for thread in threading.enumerate():
            if thread.name == "agy-update":
                thread.join(timeout=30)
        argvs = [call for call in self.calls() if isinstance(call, list)]
        self.assertEqual(argvs.count(["update"]), 1)  # once per interval, not per call
        self.assertIn(["models"], argvs)
        switches = Path(str(self.log) + ".auto-update").read_text(encoding="utf-8").split()
        self.assertEqual(len(switches), len(argvs))
        self.assertEqual(set(switches), {"true"})

    def test_updates_stay_off_when_the_person_turned_them_off(self):
        agy._last_update = None
        os.environ["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
        agy.available_models()
        for thread in threading.enumerate():
            if thread.name == "agy-update":
                thread.join(timeout=30)
        self.assertNotIn(["update"], self.calls())

    def test_missing_cli_says_how_to_install(self):
        with mock.patch.object(agy, "executable_candidates", return_value=[]):
            with self.assertRaises(ProviderError) as missing:
                agy.executable()
        self.assertIn("agy", str(missing.exception))


if __name__ == "__main__":
    unittest.main()
