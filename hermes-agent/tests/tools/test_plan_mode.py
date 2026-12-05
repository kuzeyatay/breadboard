import json
from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from types import SimpleNamespace

from tools.plan_mode import configure_plan_questions, request_user_input
from tui_gateway import server


def question(key):
    return {"id": key, "header": "Audience", "question": "Who will read it?",
            "options": [{"label": "Team (Recommended)", "description": "Use technical language."},
                        {"label": "Guests", "description": "Explain the background."}]}


def test_plan_question_round_trip(monkeypatch):
    events = Queue()
    monkeypatch.setattr(server, "_emit", lambda kind, sid, payload: events.put((kind, sid, payload)))
    sid = "plan-test"
    agent = SimpleNamespace(clarify_callback=server._agent_cbs(sid)["clarify_callback"],
                            tools=[], valid_tool_names=set(), tool_access={"request_user_input": True})
    configure_plan_questions(agent)
    configure_plan_questions(agent)
    assert [t["function"]["name"] for t in agent.tools] == ["request_user_input"]
    with ThreadPoolExecutor(1) as pool:
        result = pool.submit(request_user_input, agent, {"questions": [question("first"), question("second")]})
        for selected in (True, False):
            event, owner, prompt = events.get(timeout=5)
            assert (event, owner) == ("clarify.request", sid)
            assert "expires_at_ms" not in prompt
            assert not result.done()
            answer = prompt["choices"][0] if selected else "The design partners"
            assert "Use technical language." in prompt["choices"][0]
            assert server._pending_clarify_for_session(sid)["request_id"] == prompt["request_id"]
            server._methods["clarify.respond"]("respond", {"session_id": sid, "request_id": prompt["request_id"],
                                                         "answer": answer})
        assert json.loads(result.result(timeout=5)) == {"answers": {
            "first": {"answers": ["Team (Recommended)"]}, "second": {"answers": ["The design partners"]}}}
    agent.tool_access = {}
    configure_plan_questions(agent)
    assert not agent.tools and not agent.valid_tool_names
    assert "error" in json.loads(request_user_input(agent, {"questions": [question("invalid")]}))


def test_invalid_batch_shows_no_partial_questions():
    agent = SimpleNamespace(tool_access={"request_user_input": True})
    result = request_user_input(agent, {"questions": [question("same_id"), question("same_id")]})
    assert "error" in json.loads(result)
