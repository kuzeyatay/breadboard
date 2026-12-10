import unittest
from unittest import mock

from chatmock.providers import dispatch, gemini_web, registry
from chatmock.providers.catalog import provider_spec


class GeminiWebTests(unittest.TestCase):
    def test_wired_as_a_browser_provider(self):
        spec = provider_spec("googleweb")
        self.assertIs(dispatch._client_for(spec), gemini_web)
        self.assertTrue(registry.drives_a_browser("googleweb/auto"))
        self.assertIn("auto", gemini_web.cached_model_ids())

    def test_every_lane_is_released(self):
        page = object()
        with mock.patch.object(gemini_web, "_ensure_page", return_value=page), \
             mock.patch.object(gemini_web, "_submit", return_value=0), \
             mock.patch.object(gemini_web, "_collect", return_value="```\n{\"name\": \"t\", \"arguments\": {}}\n```"):
            tools = [{"type": "function", "function": {"name": "t", "parameters": {}}}]
            body = {"messages": [{"role": "user", "content": "hi"}], "tools": tools}
            done = gemini_web.request_chat(None, body, "auto", stream=False)
            self.assertEqual(done.json()["choices"][0]["finish_reason"], "tool_calls")
            unread = gemini_web.request_chat(None, body, "auto", stream=True)
            unread.close()  # a client that left before reading
            streamed = gemini_web.request_chat(None, body, "auto", stream=True)
            out = b"".join(streamed.iter_stream())
            self.assertIn(b'"tool_calls"', out)
            self.assertNotIn(b'"content": "```', out)  # the call never leaks as prose
        self.assertFalse(any(lane.lock.locked() for lane in gemini_web._lanes.values()))

    def test_models_are_named_the_same_in_every_language(self):
        # Measured 2026-12-06 on a Turkish account: titles are localized, the
        # sublabel names the model, upsell rows are not on the plan.
        raw = [
            {"optionId": "bard-mode-option-8c46", "title": "Otomatik", "description": "İhtiyaçlarınıza uyum sağlar"},
            {"optionId": "bard-mode-option-56fd", "title": "Günlük işlerde yardım", "description": "4 Hydrogen"},
            {"optionId": "bard-mode-option-e6fa", "title": "Daha ayrıntılı analiz", "description": "4 Neon", "checked": True},
            {"optionId": "bard-mode-option-upsell_MODE_CATEGORY_ULTRA", "title": "Kodlama", "description": "4 Karbon"},
        ]
        rows = gemini_web._model_rows(raw)
        self.assertEqual([r["slug"] for r in rows], ["auto", "gemini-4-hydrogen", "gemini-4-neon"])
        english = gemini_web._model_rows([{"optionId": "bard-mode-option-8c46", "title": "Auto", "description": "Adapts to your needs"}])
        self.assertEqual(english[0]["slug"], "auto")

    def test_rows_from_label_slugging_builds_are_dropped(self):
        stale = {"signedIn": True, "models": [{"slug": "y-ksek", "title": "Yüksek"}]}
        with mock.patch.object(gemini_web, "cached_state", return_value=stale):
            self.assertEqual(gemini_web.cached_model_ids(), ["auto"])
            self.assertTrue(gemini_web.models_stale())
        fresh = {"signedIn": True, "models": [{"slug": "gemini-4-neon", "optionId": "bard-mode-option-e6fa"}]}
        with mock.patch.object(gemini_web, "cached_state", return_value=fresh):
            self.assertEqual(gemini_web.cached_model_ids(), ["gemini-4-neon"])
            self.assertFalse(gemini_web.models_stale())

    def test_thinking_level_is_reasoning_effort(self):
        self.assertEqual(registry.reasoning_efforts_for("googleweb/gemini-4-neon"), ["low", "medium", "high"])
        with mock.patch.object(gemini_web, "_ensure_page", return_value=object()), \
             mock.patch.object(gemini_web, "_submit", return_value=0) as submit, \
             mock.patch.object(gemini_web, "_collect", return_value="ok"):
            body = {"messages": [{"role": "user", "content": "hi"}], "reasoning_effort": "high"}
            gemini_web.request_chat(None, body, "gemini-4-neon", stream=False)
        self.assertEqual(submit.call_args.args[1], "gemini-4-neon")
        self.assertEqual(submit.call_args.args[4], "high")


if __name__ == "__main__":
    unittest.main()
