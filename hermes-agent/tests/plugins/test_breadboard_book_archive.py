"""Book searches must not grant their own setup permission."""

import json

import pytest

import plugins.breadboard as breadboard
import tools.approval as approval


@pytest.mark.parametrize("consent", [True, False, None])
def test_first_book_search(monkeypatch, consent):
    bodies = []
    approvals = []
    waits = []

    class Connection:
        def __init__(self, *_args, **_kwargs):
            pass

        def request(self, method, route, *, body, headers):
            assert route == "/api/hermes/tools/book-archive"
            bodies.append(json.loads(body))

        def getresponse(self):
            if consent is not None and not bodies[-1].get("permissionGranted"):
                self.status = 428
                self.payload = {"code": "book_archive_permission_required", "error": "Download the catalog?"}
            elif not waits:
                self.status = 200
                self.payload = {"ok": True, "data": {"pending": {"retryAfterSeconds": 8, "detail": "Indexing"}}}
            else:
                self.status = 200
                self.payload = {"ok": True, "data": {"installation_notice": "Installed.", "books": [{"title": "Persuasion"}]}}
            return self

        def read(self, _limit):
            return json.dumps(self.payload).encode()

        def close(self):
            pass

    def approve(tool_name, reason, **kwargs):
        approvals.append((tool_name, reason))
        return {"approved": consent}

    monkeypatch.setenv("BREADBOARD_HERMES_TOOL_SECRET", "test-secret")
    monkeypatch.setattr(approval, "request_tool_approval", approve)
    monkeypatch.setattr(breadboard, "HTTPConnection", Connection)
    monkeypatch.setattr(breadboard, "_wait_interruptibly", lambda seconds: waits.append(seconds) or True)
    schema = next(tool[3] for tool in breadboard._TOOLS if tool[0] == "book_archive_search")
    assert set(schema["parameters"]["properties"]) == {"query", "count"}
    result = json.loads(breadboard._call_breadboard(
        {"query": "Jane Austen"}, tool_name="book_archive_search",
        route="/api/hermes/tools/book-archive", route_kind="book_archive", task_id="session-1",
    ))
    assert approvals == ([] if consent is None else [("book_archive_search", "Download the catalog?")])
    assert bodies[0] == {"tool": "book_archive_search", "args": {"query": "Jane Austen"}}
    if consent is False:
        assert len(bodies) == 1
        assert not waits
        assert "declined" in result["error"]
    else:
        assert waits == [8]
        assert result["installation_notice"] == "Installed."
        assert "tell_the_user_rule" not in result
        assert result["books"][0]["title"] == "Persuasion"
        assert all(body.get("permissionGranted") == consent for body in bodies[1:])
