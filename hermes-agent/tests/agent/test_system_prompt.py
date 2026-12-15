"""Tests for agent/system_prompt.py — context-file cwd wiring."""

from types import SimpleNamespace
from unittest.mock import patch

from agent.system_prompt import build_system_prompt_parts


def _make_agent(**overrides):
    base = dict(
        load_soul_identity=False,
        skip_context_files=False,
        valid_tool_names=[],
        _task_completion_guidance=False,
        _tool_use_enforcement=False,
        _environment_probe=False,
        _kanban_worker_guidance="",
        _memory_store=None,
        _memory_manager=None,
        model="",
        provider="",
        platform="",
        pass_session_id=False,
        session_id="",
    )
    base.update(overrides)
    return SimpleNamespace(**base)


def _captured_context_cwd(agent):
    """The cwd build_system_prompt_parts hands to build_context_files_prompt."""
    captured = {}

    def fake_context_files(
        cwd=None, skip_soul=False, context_length=None,
        allow_install_tree_fallback=False,
    ):
        captured["cwd"] = cwd
        return ""

    with (
        patch("run_agent.load_soul_md", return_value=""),
        patch("run_agent.build_nous_subscription_prompt", return_value=""),
        patch("run_agent.build_environment_hints", return_value=""),
        patch("run_agent.build_context_files_prompt", side_effect=fake_context_files),
    ):
        build_system_prompt_parts(agent)
    return captured["cwd"]


class TestContextFileCwd:
    def test_none_when_terminal_cwd_unset(self, monkeypatch):
        # Unset → None, so discovery falls back to the launch dir inside
        # build_context_files_prompt (the local-CLI #19242 contract).
        monkeypatch.delenv("TERMINAL_CWD", raising=False)
        assert _captured_context_cwd(_make_agent()) is None

    def test_configured_dir_when_terminal_cwd_set(self, monkeypatch, tmp_path):
        monkeypatch.setenv("TERMINAL_CWD", str(tmp_path))
        assert _captured_context_cwd(_make_agent()) == tmp_path


def _stable_prompt(agent):
    with (
        patch("run_agent.load_soul_md", return_value=""),
        patch("run_agent.build_nous_subscription_prompt", return_value=""),
        patch("run_agent.build_environment_hints", return_value=""),
        patch("run_agent.build_context_files_prompt", return_value=""),
    ):
        return build_system_prompt_parts(agent)["stable"]


def _init_code_repo(path):
    """A git repo that actually holds code — the coding posture requires a source
    file (or manifest), not a bare ``.git`` (a prose/notes repo stays general)."""
    import subprocess

    subprocess.run(["git", "-C", str(path), "init", "-q"], check=True)
    (path / "main.py").write_text("print('hi')\n")


class TestCodingContextBlock:
    def test_injected_when_active(self, monkeypatch, tmp_path):
        _init_code_repo(tmp_path)
        monkeypatch.setenv("TERMINAL_CWD", str(tmp_path))
        agent = _make_agent(valid_tool_names=["read_file"], platform="cli")
        stable = _stable_prompt(agent)
        assert "coding agent" in stable
        assert "Workspace" in stable

    def test_absent_when_off(self, monkeypatch, tmp_path):
        _init_code_repo(tmp_path)
        monkeypatch.setenv("TERMINAL_CWD", str(tmp_path))
        agent = _make_agent(valid_tool_names=["read_file"], platform="cli")
        # Drive the real path: force the resolved mode to "off" via config.
        with patch("agent.coding_context._coding_mode", return_value="off"):
            stable = _stable_prompt(agent)
        assert "coding agent" not in stable

    def test_absent_without_tools(self, monkeypatch, tmp_path):
        _init_code_repo(tmp_path)
        monkeypatch.setenv("TERMINAL_CWD", str(tmp_path))
        agent = _make_agent(valid_tool_names=[], platform="cli")
        assert "coding agent" not in _stable_prompt(agent)


class TestTelegramRichMessagesHint:
    """Verify that TELEGRAM_RICH_MESSAGES_HINT is conditionally included."""

    def test_base_hint_without_rich_messages(self, monkeypatch):
        """When rich_messages is False (default), only the base hint is used."""
        agent = _make_agent(platform="telegram")
        # Mock config to return rich_messages: false (default)
        with patch("hermes_cli.config.load_config_readonly") as mock_cfg:
            mock_cfg.return_value = {
                "platforms": {"telegram": {"extra": {"rich_messages": False}}}
            }
            stable = _stable_prompt(agent)
        # Base hint should be present
        assert "Standard Markdown is automatically converted" in stable
        # Rich-messages extension should NOT be present
        assert "lean into it" not in stable
        assert "task lists" not in stable

    def test_rich_hint_with_rich_messages_enabled(self, monkeypatch):
        """When rich_messages is True, the rich-messages extension is appended."""
        agent = _make_agent(platform="telegram")
        with patch("hermes_cli.config.load_config_readonly") as mock_cfg:
            mock_cfg.return_value = {
                "platforms": {"telegram": {"extra": {"rich_messages": True}}}
            }
            stable = _stable_prompt(agent)
        # Base hint should be present
        assert "Standard Markdown is automatically converted" in stable
        # Rich-messages extension should be present
        assert "lean into it" in stable
        assert "task lists" in stable
        assert "math/formulas" in stable

    def test_base_hint_without_config(self, monkeypatch):
        """When config has no telegram section, only base hint is used."""
        agent = _make_agent(platform="telegram")
        with patch("hermes_cli.config.load_config_readonly") as mock_cfg:
            mock_cfg.return_value = {}
            stable = _stable_prompt(agent)
        assert "Standard Markdown is automatically converted" in stable
        assert "lean into it" not in stable


class TestBreadboardNeverReadsTheHermesTree:
    """A Breadboard chat must not take the Hermes source tree for the user's project."""

    def _install_tree(self):
        from agent.runtime_cwd import _PACKAGE_ROOT

        return _PACKAGE_ROOT

    def test_install_tree_cwd_is_treated_as_the_fallback(self, monkeypatch):
        # Live 2026-11-30: TERMINAL_CWD came to point at the Hermes tree, which
        # counted as an explicitly configured cwd, and every chat carried this
        # repo's contributor AGENTS.md in its system prompt.
        monkeypatch.setenv("TERMINAL_CWD", str(self._install_tree()))
        assert _captured_context_cwd(_make_agent(platform="breadboard")) is None
        monkeypatch.setenv("TERMINAL_CWD", str(self._install_tree() / "agent"))
        assert _captured_context_cwd(_make_agent(platform="breadboard")) is None

    def test_a_real_workspace_is_still_read(self, monkeypatch, tmp_path):
        monkeypatch.setenv("TERMINAL_CWD", str(tmp_path))
        assert _captured_context_cwd(_make_agent(platform="breadboard")) == tmp_path

    def test_other_surfaces_keep_an_explicit_in_tree_cwd(self, monkeypatch):
        # Developing Hermes in its own tree from the CLI is deliberate.
        monkeypatch.setenv("TERMINAL_CWD", str(self._install_tree()))
        assert _captured_context_cwd(_make_agent(platform="cli")) == self._install_tree()

    def test_the_contributor_guide_does_not_reach_a_breadboard_prompt(self, monkeypatch):
        monkeypatch.setenv("TERMINAL_CWD", str(self._install_tree()))
        with (
            patch("run_agent.load_soul_md", return_value=""),
            patch("run_agent.build_nous_subscription_prompt", return_value=""),
            patch("run_agent.build_environment_hints", return_value=""),
        ):
            parts = build_system_prompt_parts(_make_agent(platform="breadboard"))
            in_tree = build_system_prompt_parts(_make_agent(platform="cli"))
        text = lambda value: "\n".join(str(v) for v in (value.values() if isinstance(value, dict) else value))  # noqa: E731
        assert "Hermes Agent - Development Guide" not in text(parts)
        assert "Hermes Agent - Development Guide" in text(in_tree)


class TestBreadboardRuntimeGuidance:
    def test_only_the_native_terminal_receives_windows_bash_instructions(self, monkeypatch):
        from agent.prompt_builder import build_environment_hints, _WINDOWS_BASH_SHELL_HINT

        monkeypatch.setenv("TERMINAL_ENV", "local")
        monkeypatch.setenv("HERMES_ENVIRONMENT_HINT", "custom environment")

        def windows_environment(**kwargs):
            with patch("sys.platform", "win32"), patch("agent.prompt_builder.is_wsl", return_value=False):
                return build_environment_hints(**kwargs)

        with patch("run_agent.build_environment_hints", side_effect=windows_environment):
            breadboard = build_system_prompt_parts(_make_agent(
                platform="breadboard", skip_context_files=True,
                valid_tool_names=["terminal_execute_command"],
            ))["stable"]
            native = build_system_prompt_parts(_make_agent(
                platform="cli", skip_context_files=True, valid_tool_names=["terminal"],
            ))["stable"]
        assert _WINDOWS_BASH_SHELL_HINT not in breadboard
        assert _WINDOWS_BASH_SHELL_HINT in native
        for prompt in (breadboard, native):
            assert "Host: Windows" in prompt
            assert "custom environment" in prompt

    def test_compact_guidance_preserves_tool_gates_and_steering(self):
        from agent.prompt_builder import STEER_CHANNEL_NOTE

        agent = _make_agent(
            platform="breadboard", valid_tool_names=["garden_search", "clarify"],
            _task_completion_guidance=True,
        )
        prompt = _stable_prompt(agent)
        assert _stable_prompt(agent) == prompt
        assert STEER_CHANNEL_NOTE in prompt
        assert "skill_view" not in prompt
        assert "clarify" in prompt
        agent.valid_tool_names = ["garden_search"]
        assert "clarify" not in _stable_prompt(agent)
        agent.platform = "cli"
        assert len(prompt) < len(_stable_prompt(agent))

    def test_custom_identity_and_context_survive(self):
        agent = _make_agent(platform="breadboard", valid_tool_names=["garden_search"])
        with (
            patch("run_agent.load_soul_md", return_value="Chosen identity"),
            patch("run_agent.build_context_files_prompt", return_value="Workspace rules"),
        ):
            parts = build_system_prompt_parts(agent, system_message="Caller context")
        assert parts["stable"].startswith("Chosen identity")
        assert "Workspace rules" in parts["context"]
        assert "Caller context" in parts["context"]
