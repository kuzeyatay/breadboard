from __future__ import annotations

import copy
import re
import unittest

from chatmock.providers.openai_compatible import _expand_shorthand_classes, build_payload


def _tool(parameters: dict) -> dict:
    return {"type": "function", "function": {"name": "t", "description": "d", "parameters": parameters}}


_PARAMETERS = {
    "type": "object",
    "properties": {
        "dates": {"type": "array", "items": {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$"}},
        "rows": {
            "type": "array",
            "maxItems": 5000,
            "items": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "maxLength": 2000},
                    "title": {"type": "string", "maxLength": 300},
                    "pattern": {"type": "string", "enum": [r"\d", "x"]},
                },
            },
        },
    },
}


class GrammarSafeToolsTests(unittest.TestCase):
    def _sent_parameters(self, provider_id: str) -> dict:
        payload = {"messages": [], "tools": [_tool(copy.deepcopy(_PARAMETERS))]}
        out = build_payload(payload, "m", stream=False, provider_id=provider_id)
        return out["tools"][0]["function"]["parameters"]

    def test_custom_endpoint_gets_a_grammar_compilable_schema(self):
        params = self._sent_parameters("custom")
        rows = params["properties"]["rows"]
        self.assertEqual(params["properties"]["dates"]["items"]["pattern"], "^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
        self.assertNotIn("maxItems", rows)
        self.assertNotIn("maxLength", rows["items"]["properties"]["url"])
        # Bounds a grammar can hold are kept.
        self.assertEqual(rows["items"]["properties"]["title"]["maxLength"], 300)
        # A property named "pattern" is a schema, and enum entries are data.
        self.assertEqual(rows["items"]["properties"]["pattern"]["enum"], [r"\d", "x"])

    def test_other_providers_receive_the_schema_unchanged(self):
        self.assertEqual(self._sent_parameters("openrouter"), _PARAMETERS)

    def test_caller_tools_are_not_mutated(self):
        tools = [_tool(copy.deepcopy(_PARAMETERS))]
        build_payload({"messages": [], "tools": tools}, "m", stream=False, provider_id="custom")
        self.assertEqual(tools[0]["function"]["parameters"], _PARAMETERS)

    def test_expanded_patterns_match_the_same_strings(self):
        cases = {
            r"^\d+$": ["123", "12a", ""],
            r"^[\d-]+$": ["12-3", "1a", "-"],
            r"^\w+\s\w+$": ["ab cd", "ab\tcd", "ab  cd", "a-b c"],
            r"^\D\S$": ["a1", "1a", "a "],
            r"^[^\d]+$": ["ab", "a1"],
            r"^C:\\docs$": ["C:\\docs", "C:docs"],
        }
        for original, samples in cases.items():
            expanded = _expand_shorthand_classes(original)
            self.assertNotRegex(expanded, r"(?<!\\)(?:\\\\)*\\[dwsDWS]", original)
            for sample in samples:
                self.assertEqual(
                    bool(re.fullmatch(original, sample, re.ASCII)),
                    bool(re.fullmatch(expanded, sample)),
                    f"{original!r} vs {expanded!r} on {sample!r}",
                )


if __name__ == "__main__":
    unittest.main()
