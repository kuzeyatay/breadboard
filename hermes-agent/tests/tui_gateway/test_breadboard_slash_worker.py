"""Only explicit CLI requests need slash subprocesses for Breadboard chats."""

import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from tui_gateway import server


@pytest.fixture
def gateway(monkeypatch, tmp_path):
    import agent.credits_tracker as credits
    import tools.approval as approval

    def noop(*args, **kwargs):
        return None

    for name in (
        "_wire_callbacks", "_emit", "_register_session_cwd",
        "_notify_session_boundary", "_schedule_mcp_late_refresh",
        "_persist_live_session_runtime", "_start_notification_poller",
        "_prepare_agent_model_client", "_get_db", "_probe_config_health",
        "_live_slash_command_output", "_mirror_slash_side_effects",
    ):
        monkeypatch.setattr(server, name, noop)
    monkeypatch.setattr(credits, "seed_credits_at_session_start", noop)
    monkeypatch.setattr(approval, "register_gateway_notify", noop)
    monkeypatch.setattr(approval, "load_permanent_allowlist", noop)
    monkeypatch.setattr("hermes_cli.plugins.get_plugin_command_handler", noop)
    monkeypatch.setattr("agent.skill_commands.get_skill_commands", lambda: {})
    monkeypatch.setattr(server, "_sessions", {})
    monkeypatch.setattr(server, "_session_info", lambda *_: {})
    monkeypatch.setattr(server, "_resolve_model", lambda: "default")
    monkeypatch.setattr(server, "_config_model_target", lambda: ("default", "custom"))
    agent = SimpleNamespace(model="test-model")
    monkeypatch.setattr(server, "_make_agent", lambda *a, **kw: agent)
    create = Mock(side_effect=lambda *a, **kw: Mock(run=Mock(return_value="help text")))
    monkeypatch.setattr(server, "_SlashWorker", create)

    def start(kind="deferred", source="breadboard"):
        if kind == "deferred":
            session = {
                "session_key": "test-key", "agent_ready": threading.Event(),
                "source": source, "slash_worker": None,
            }
            server._sessions["chat"] = session
            server._start_agent_build("chat", session)
            assert session["agent_ready"].wait(15)
            assert not session.get("agent_error")
        else:
            server._init_session(
                "chat", "test-key", agent, [], cwd=str(tmp_path), source=source,
            )
        return server._sessions["chat"]

    return start, create


def command():
    return server._methods["slash.exec"]("request", {"session_id": "chat", "command": "help"})


@pytest.mark.parametrize("kind", ["deferred", "eager"])
def test_worker_starts_only_for_a_cli_command(gateway, kind, tmp_path):
    start, create = gateway
    session = start(kind)
    assert session["agent"].model == "test-model"
    create.assert_not_called()
    session["agent"].model = "new-model"
    server._restart_slash_worker("chat", session)
    create.assert_not_called()
    session["profile_home"] = str(tmp_path)
    for _ in range(2):
        assert command()["result"]["output"] == "help text"
    create.assert_called_once_with("test-key", "new-model", profile_home=str(tmp_path))
    worker = session["slash_worker"]
    assert worker.run.call_count == 2
    session["agent"].model = "after-switch"
    server._restart_slash_worker("chat", session)
    worker.close.assert_called_once_with()
    assert command()["result"]["output"] == "help text"
    create.assert_called_with("test-key", "after-switch", profile_home=str(tmp_path))


@pytest.mark.parametrize("kind", ["deferred", "eager"])
def test_standalone_terminal_still_prepares_commands(gateway, kind):
    start, create = gateway
    session = start(kind, "tui")
    create.assert_called_once_with("test-key", "test-model", profile_home=None)
    assert session["slash_worker"] is not None


def test_overlapping_first_requests_share_one_worker(gateway):
    start, create = gateway
    session = start()
    create.assert_not_called()
    attempted = threading.Event()
    entered = threading.Event()
    release = threading.Event()

    def new_worker(*args, **kwargs):
        entered.set()
        assert release.wait(10)
        return Mock(run=Mock(return_value="help text"))

    create.side_effect = new_worker

    def second():
        attempted.set()
        return command()

    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(command)
        try:
            assert entered.wait(10)
            other = pool.submit(second)
            assert attempted.wait(10)
        finally:
            release.set()
        for request in [first, other]:
            assert request.result()["result"]["output"] == "help text"
    assert create.call_count == 1
    assert session["slash_worker"].run.call_count == 2
