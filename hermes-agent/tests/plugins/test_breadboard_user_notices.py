"""Tool limitations reach the model first, so the answer can say them."""

import json

import plugins.breadboard as breadboard


def test_notices_are_found_at_any_depth_and_hoisted_first():
    result = {
        "ok": True,
        "data": {
            "paragraphs": [],
            "detector": {"unavailable": {"error": "detector_installing", "detail": "Not enough free disk space."}},
            "tell_the_user": "Only facts and style were checked.",
        },
    }
    hoisted = breadboard._hoist_user_notices(result)
    assert list(hoisted)[0] == "tell_the_user"
    assert hoisted["tell_the_user"] == ["Only facts and style were checked.", "Not enough free disk space."]
    assert hoisted["data"] == result["data"]


def test_ordinary_results_pass_through_untouched():
    for result in (
        {"ok": True, "data": {"unavailable": None, "degraded": False, "items": [1, 2]}},
        {"ok": True, "unavailable": ["video", "audio"]},
        "plain text",
    ):
        assert breadboard._hoist_user_notices(result) == result


def test_degraded_accepts_a_sentence_or_detail():
    assert breadboard._user_notices({"degraded": "Used cached prices from yesterday."}) == ["Used cached prices from yesterday."]
    assert breadboard._user_notices({"x": [{"degraded": {"detail": "Two pages failed to load."}}]}) == ["Two pages failed to load."]
    assert json.dumps(breadboard._hoist_user_notices({"degraded": True})) == json.dumps({"degraded": True})


def _pending(seconds=15):
    return json.dumps({"ok": True, "data": {"pending": {"detail": "The detector is downloading.", "retryAfterSeconds": seconds}}})


def test_a_pending_tool_is_waited_out_inside_the_same_call(monkeypatch):
    answers = [_pending(), _pending(), json.dumps({"ok": True, "data": {"done": True}})]
    calls, waits = [], []
    monkeypatch.setattr(breadboard, "_call_breadboard_once", lambda *a, **k: calls.append(k) or answers[len(calls) - 1])
    monkeypatch.setattr(breadboard, "_wait_interruptibly", lambda seconds: waits.append(seconds) or True)
    out = breadboard._call_breadboard({"x": 1}, tool_name="humanize_check", route="r", route_kind="k", task_id="t")
    assert json.loads(out) == {"ok": True, "data": {"done": True}}
    assert len(calls) == 3 and waits == [15.0, 15.0]


def test_waiting_has_a_budget_and_then_tells_the_user(monkeypatch):
    monkeypatch.setenv("BREADBOARD_PENDING_WAIT_SECONDS", "40")
    calls = []
    monkeypatch.setattr(breadboard, "_call_breadboard_once", lambda *a, **k: calls.append(1) or _pending(30))
    monkeypatch.setattr(breadboard, "_wait_interruptibly", lambda seconds: True)
    out = json.loads(breadboard._call_breadboard({}, tool_name="humanize_check", route="r", route_kind="k", task_id="t"))
    assert len(calls) == 2
    assert out["tell_the_user"][0].startswith("humanize_check was still not ready after waiting about 1 min: The detector is downloading.")
    assert out["data"]["pending"]["retryAfterSeconds"] == 30


def test_stopping_the_turn_ends_the_wait(monkeypatch):
    calls = []
    monkeypatch.setattr(breadboard, "_call_breadboard_once", lambda *a, **k: calls.append(1) or _pending())
    monkeypatch.setattr(breadboard, "_wait_interruptibly", lambda seconds: False)
    out = json.loads(breadboard._call_breadboard({}, tool_name="t", route="r", route_kind="k", task_id="t"))
    assert len(calls) == 1 and "still not ready" in out["tell_the_user"][0]


def test_results_without_pending_return_at_once(monkeypatch):
    monkeypatch.setattr(breadboard, "_call_breadboard_once", lambda *a, **k: '{"ok": true, "pending": []}')
    monkeypatch.setattr(breadboard, "_wait_interruptibly", lambda seconds: (_ for _ in ()).throw(AssertionError("waited")))
    assert breadboard._call_breadboard({}, tool_name="t", route="r", route_kind="k") == '{"ok": true, "pending": []}'


def test_a_reason_repeated_inside_its_explanation_is_listed_once():
    result = {"data": {
        "tell_the_user": "The detector did not run (Not enough free disk space.), so there are no scores.",
        "detector": {"unavailable": {"detail": "Not enough free disk space."}},
    }}
    assert breadboard._hoist_user_notices(result)["tell_the_user"] == [
        "The detector did not run (Not enough free disk space.), so there are no scores."
    ]
