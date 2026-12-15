from __future__ import annotations

"""OpenAI chat-completions facade backed by the official Claude Code CLI.

Claude Pro/Max credentials are deliberately owned and refreshed by Claude
Code.  This module does not open ``~/.claude/.credentials.json`` and does not
reimplement Anthropic OAuth.  It asks the signed-in CLI for one constrained
model decision, then translates that decision to the OpenAI-shaped response
Hermes already consumes.

Only ``cliproxy/claude-*`` models are routed here by ``providers.dispatch``.
Every other subscription continues through CLIProxyAPI unchanged.
"""

import base64
import hashlib
import json
import os
import queue
import re
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, Iterator, List

import requests

from ..temp_cleanup import SessionLease
from ..utils import eprint
from . import claude_profiles, pxpipe
from .store import ResolvedCredentials
from .types import ModelCall, ProviderError

# One Claude Code call has to cover everything Breadboard asks a model for, so
# the budget is set by the slowest legitimate turn rather than the common one.
# The in-chat visualizer is that turn: it asks for a complete three-file mini-app
# as a single structured tool argument. Replaying one end to end took 265s and
# 25.7k output tokens for a short conversation at default effort, and real turns
# are heavier still — tens of thousands of input tokens and ``--effort high``.
#
# The previous 240s ceiling stopped that generation roughly twenty seconds from
# done. Nothing downstream can tell a cut-off answer from a broken one, so Hermes
# spent all three of its retries re-running the same doomed call: one visualizer
# request became thirteen minutes of silence and then the timeout as the answer.
#
# The ceiling stays below the OpenAI client's own ten-minute default — Hermes
# configures no provider timeout — so a CLI that really is stuck still comes back
# as the explanation below instead of the client's bare read timeout.
#
# That ceiling only binds callers that wait for one complete JSON body. A
# streaming caller (Hermes chat) is kept alive with empty chunks while the CLI
# works, so it gets the much larger stream ceiling below instead. Seen
# 2026-11-28: a chat step that had to write a measuring script over a large
# Mendix export ran past 540s while still generating; the 502 was retried three
# times by Hermes, and the turn burned 34 minutes before failing.
_DEFAULT_REQUEST_TIMEOUT_SECONDS = 540
_MIN_REQUEST_TIMEOUT_SECONDS = 30
_MAX_REQUEST_TIMEOUT_SECONDS = 570
_DEFAULT_STREAM_TIMEOUT_SECONDS = 1800
_MAX_STREAM_TIMEOUT_SECONDS = 7200
# Wall-clock is the wrong signal for "stuck": a healthy CLI streams thinking
# and text deltas continuously, so silence this long means it is wedged.
# Large-context prefill at high effort is the slowest legitimate gap.
_IDLE_TIMEOUT_SECONDS = 240
# A streaming call that finishes (or fails) this fast is answered exactly as
# before, so quick refusals — rate limits, sign-in, a bad proxy — still reach
# dispatch as real HTTP errors it can fall back on.
_STREAM_COMMIT_SECONDS = 45
_KEEPALIVE_SECONDS = 15
_MAX_TOOL_CALLS = 16


def _clamped_env_seconds(name: str, default: int, low: int, high: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return default
    return max(low, min(high, value))


def _request_timeout_seconds() -> int:
    """The wall-clock budget for one non-streaming CLI call."""
    return _clamped_env_seconds(
        "CHATMOCK_CLAUDE_CODE_TIMEOUT_SECONDS",
        _DEFAULT_REQUEST_TIMEOUT_SECONDS,
        _MIN_REQUEST_TIMEOUT_SECONDS,
        _MAX_REQUEST_TIMEOUT_SECONDS,
    )


def _stream_timeout_seconds() -> int:
    """The wall-clock ceiling for one streaming CLI call that keeps producing output."""
    return _clamped_env_seconds(
        "CHATMOCK_CLAUDE_CODE_STREAM_TIMEOUT_SECONDS",
        _DEFAULT_STREAM_TIMEOUT_SECONDS,
        _MIN_REQUEST_TIMEOUT_SECONDS,
        _MAX_STREAM_TIMEOUT_SECONDS,
    )


# A call stopped at its ceiling was still generating: sending the very same
# request again takes just as long and ends the same way. Hermes retries a
# failed call up to three times without changing it (seen 2026-11-28: three
# nine-minute attempts in a row, 27 minutes of quota for no answer), so the
# request is remembered for a while and its repeat is refused at once with the
# same explanation. Anything that changes the request — a new message, another
# model or effort — is a different key and runs normally.
_CEILING_MEMORY_SECONDS = 30 * 60
_ceiling_stops: Dict[str, tuple[float, str]] = {}
_ceiling_lock = threading.Lock()


def _request_key(model: str, command: List[str], cli_input: str) -> str:
    digest = hashlib.sha256()
    for part in (model, "--effort" in command and command[command.index("--effort") + 1] or "", cli_input):
        digest.update(str(part).encode("utf-8", errors="replace"))
        digest.update(b"\0")
    return digest.hexdigest()


def _recent_ceiling_stop(key: str) -> str | None:
    now = time.monotonic()
    with _ceiling_lock:
        for stale in [k for k, (at, _m) in _ceiling_stops.items() if now - at > _CEILING_MEMORY_SECONDS]:
            del _ceiling_stops[stale]
        entry = _ceiling_stops.get(key)
    return entry[1] if entry else None


def _remember_ceiling_stop(key: str, message: str) -> None:
    with _ceiling_lock:
        _ceiling_stops[key] = (time.monotonic(), message)


class _CliStopped(Exception):
    """The CLI was stopped before it finished: ``kind`` says why."""

    def __init__(self, kind: str, seconds: float) -> None:
        super().__init__(kind)
        self.kind = kind
        self.seconds = int(seconds)


def _kill_tree(process: "subprocess.Popen[str]") -> None:
    if process.poll() is not None:
        return
    if os.name == "nt":
        # claude.cmd (npm installs) is a cmd.exe wrapper; killing only it
        # would leave the real CLI generating. The runtime's PATH is closed,
        # so name taskkill by its System32 path.
        taskkill = Path(os.environ.get("SystemRoot") or r"C:\Windows") / "System32" / "taskkill.exe"
        try:
            subprocess.run(
                [str(taskkill), "/T", "/F", "/PID", str(process.pid)],
                capture_output=True,
                timeout=15,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            pass
    if process.poll() is None:
        try:
            process.kill()
        except OSError:
            pass


# Breadboard's functions reach the CLI as real tools, served by a tiny MCP
# server the CLI starts for the call (``claude_tools_mcp.py``). Before this the
# functions were only described in the system prompt and the answer had to come
# back through a structured-output tool: the model asked for a function the CLI
# did not know, was refused, and asked again; a long answer was written once as
# text and once more as structured content. With real tools the model's first
# reply is already the answer — plain text, or tool calls the CLI recognises —
# and it arrives exactly as the API sends it.
#
# The server never runs anything. Hermes runs Breadboard's functions, so the
# moment the model has finished a reply that calls one, the CLI is stopped and
# the calls are handed back (see ``_launch``).
_MCP_SERVER = "breadboard"
_MCP_PREFIX = f"mcp__{_MCP_SERVER}__"
_MCP_SCRIPT = Path(__file__).with_name("claude_tools_mcp.py")
_TOOL_NAME = re.compile(r"^[A-Za-z0-9_-]+$")
_MAX_TOOL_NAME_CHARS = 64


def _native_tools_enabled() -> bool:
    """CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS=0 goes back to the structured-output path."""
    return os.environ.get("CHATMOCK_CLAUDE_CODE_NATIVE_TOOLS", "").strip().lower() not in {
        "0", "false", "no", "off",
    }


def _can_serve_natively(names: List[str]) -> bool:
    return _MCP_SCRIPT.is_file() and all(
        _TOOL_NAME.match(name) and len(_MCP_PREFIX) + len(name) <= _MAX_TOOL_NAME_CHARS
        for name in names
    )


def _handed_over_calls(stdout: str, functions: "frozenset[str]") -> Dict[str, Any] | None:
    """A result body from the model's last reply, when it called Breadboard functions.

    Reads the kept assistant frames of the last model message: its text is the
    content and each ``mcp__breadboard__<name>`` tool use is one call. Returns
    None when that message called no known function.
    """
    message_id = None
    text: List[str] = []
    calls: List[Dict[str, Any]] = []
    usage: Dict[str, Any] = {}
    for line in (stdout or "").splitlines():
        if '"assistant"' not in line[:64]:
            continue
        try:
            frame = json.loads(line)
        except ValueError:
            continue
        message = frame.get("message") if isinstance(frame, dict) else None
        if frame.get("type") != "assistant" or not isinstance(message, dict):
            continue
        if message.get("id") != message_id:
            message_id, text, calls = message.get("id"), [], []
        if isinstance(message.get("usage"), dict):
            usage = message["usage"]
        for block in message.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and isinstance(block.get("text"), str):
                text.append(block["text"])
            elif block.get("type") == "tool_use":
                name = str(block.get("name") or "")
                if name.startswith(_MCP_PREFIX) and name[len(_MCP_PREFIX):] in functions:
                    arguments = block.get("input")
                    calls.append({
                        "name": name[len(_MCP_PREFIX):],
                        "arguments": arguments if isinstance(arguments, dict) else {},
                    })
    if not calls:
        return None
    return {
        "type": "result",
        "is_error": False,
        "structured_output": {"content": "".join(text).strip(), "tool_calls": calls[:_MAX_TOOL_CALLS]},
        "usage": usage,
    }


class _ReplyWatch:
    """Rebuilds the model's current reply from stream events, and says when to hand over.

    The events of one model message arrive strictly in order — each block's
    start, its deltas, its stop, then ``message_delta`` with the stop reason —
    so the reply read from them is complete the moment that last event is
    seen. The CLI's own ``assistant`` frames carry the same blocks but are not
    ordered against it, and a stop decided from them once let the CLI start a
    second model request (live QA 2026-11-30: one tool step billed twice).
    """

    def __init__(self) -> None:
        self.handed_over = threading.Event()
        self._text: List[str] = []
        self._calls: List[Dict[str, Any]] = []
        self._open: Dict[Any, Dict[str, Any]] = {}

    def note_event(self, event: Any) -> None:
        if self.handed_over.is_set() or not isinstance(event, dict):
            return
        kind = event.get("type")
        if kind == "message_start":
            self._text, self._calls, self._open = [], [], {}
        elif kind == "content_block_start":
            block = event.get("content_block")
            if isinstance(block, dict) and block.get("type") == "tool_use":
                call = {"name": str(block.get("name") or ""), "json": [], "input": block.get("input")}
                self._open[event.get("index")] = call
                self._calls.append(call)
        elif kind == "content_block_delta":
            delta = event.get("delta")
            if not isinstance(delta, dict):
                return
            if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                self._text.append(delta["text"])
            elif delta.get("type") == "input_json_delta" and isinstance(delta.get("partial_json"), str):
                call = self._open.get(event.get("index"))
                if call is not None:
                    call["json"].append(delta["partial_json"])
        elif kind == "message_delta":
            delta = event.get("delta")
            if (
                isinstance(delta, dict)
                and delta.get("stop_reason")
                and any(call["name"].startswith(_MCP_PREFIX) for call in self._calls)
            ):
                self.handed_over.set()

    def body(self, functions: "frozenset[str]") -> Dict[str, Any] | None:
        """The reply as a result body, or None when it called no known function."""
        calls: List[Dict[str, Any]] = []
        for call in self._calls:
            name = call["name"]
            if not name.startswith(_MCP_PREFIX) or name[len(_MCP_PREFIX):] not in functions:
                continue
            arguments: Any = None
            raw = "".join(call["json"])
            if raw.strip():
                try:
                    arguments = json.loads(raw)
                except ValueError:
                    arguments = None
            if not isinstance(arguments, dict):
                arguments = call["input"] if isinstance(call["input"], dict) else {}
            calls.append({"name": name[len(_MCP_PREFIX):], "arguments": arguments})
        if not calls:
            return None
        return {
            "type": "result",
            "is_error": False,
            "structured_output": {"content": "".join(self._text).strip(), "tool_calls": calls[:_MAX_TOOL_CALLS]},
            "usage": {},
        }


_NO_SUCH_TOOL = "No such tool available"
_NO_SUCH_TOOL_NAME = re.compile(r"No such tool available: ([A-Za-z0-9_.\-]+)")


def _refused_native_tools(line: str) -> "frozenset[str]":
    """Names the CLI refused in one stdout frame, or empty when it is not such a frame."""
    try:
        frame = json.loads(line)
    except ValueError:
        return frozenset()
    if not isinstance(frame, dict) or frame.get("type") != "user":
        return frozenset()
    message = frame.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    names = set()
    for block in content if isinstance(content, list) else []:
        if isinstance(block, dict) and block.get("type") == "tool_result":
            names.update(_NO_SUCH_TOOL_NAME.findall(json.dumps(block.get("content"))))
    return frozenset(names)


def _native_function_calls(stdout: str, functions: "frozenset[str]") -> Dict[str, Any] | None:
    """A result body built from native tool calls to Breadboard functions.

    Returns None unless the last assistant message in the kept frames called
    only known functions and the CLI refused them, i.e. exactly the case
    ``_launch`` stops on.
    """
    if not functions or _NO_SUCH_TOOL not in (stdout or ""):
        return None
    message_id = None
    calls: List[Dict[str, Any]] = []
    text: List[str] = []
    usage: Dict[str, Any] = {}
    refused: set = set()
    for line in stdout.splitlines():
        try:
            frame = json.loads(line)
        except ValueError:
            continue
        if not isinstance(frame, dict):
            continue
        if frame.get("type") == "user":
            refused.update(_refused_native_tools(line))
            continue
        message = frame.get("message")
        if frame.get("type") != "assistant" or not isinstance(message, dict):
            continue
        if message.get("id") != message_id:
            message_id, calls, text, refused = message.get("id"), [], [], set()
        if isinstance(message.get("usage"), dict):
            usage = message["usage"]
        for block in message.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and isinstance(block.get("text"), str):
                text.append(block["text"])
            elif block.get("type") == "tool_use":
                arguments = block.get("input")
                calls.append({
                    "name": block.get("name"),
                    "arguments": arguments if isinstance(arguments, dict) else {},
                })
    names = {call["name"] for call in calls}
    if not calls or not names <= functions or not names <= refused:
        return None
    return {
        "type": "result",
        "is_error": False,
        "structured_output": {
            "content": "".join(text).strip(),
            "tool_calls": calls[:_MAX_TOOL_CALLS],
        },
        "usage": usage,
    }


def _note_request_usage(requests_usage: List[Dict[str, Any]], event: Any) -> None:
    """Keep the usage of each model request the CLI makes during one call.

    One CLI call can make several model requests (a refused tool call it then
    repeats, a structured answer it has to correct). Its final ``result``
    frame only carries their sum, so the per-request figures are read here
    from the stream: ``message_start`` opens a request and ``message_delta``
    carries that request's final counts.
    """
    if not isinstance(event, dict):
        return
    kind = event.get("type")
    if kind == "message_start":
        message = event.get("message")
        usage = message.get("usage") if isinstance(message, dict) else None
        requests_usage.append(dict(usage) if isinstance(usage, dict) else {})
    elif kind == "message_delta" and requests_usage:
        usage = event.get("usage")
        if isinstance(usage, dict):
            requests_usage[-1].update(usage)


# A long answer is often written twice in one model request: first as plain
# text, then again as the structured `content` (measured 2026-11-30 on Opus at
# high effort: a 9,722-character essay took 32s as text and another 24s to
# repeat, character for character; sometimes the repeat opens with a line such
# as "I've written the essay below"). The text already holds the whole answer,
# so the CLI is stopped when the structured block begins and the text is used.
#
# The decision has to be made at that point, without seeing the block: the API
# delivers a tool call's input in one burst when it is complete, so nothing of
# the repeat is visible while it is being generated. Two things make that safe
# for a long text. In every run measured, the content was the text. And a long
# answer does not come with function calls: of the 59 Claude replies of 400+
# characters in this machine's history, none carried one (a function is
# requested natively, or after a short lead-in). A short text is never taken,
# because a short lead-in is exactly what precedes a call.
# CHATMOCK_CLAUDE_CODE_ACCEPT_DRAFT=0 turns this off.
_DRAFT_MIN_CHARS = 1500
# A turn that ended on text alone has already declined to call anything, so a
# shorter answer can be taken; below this a restated answer costs little, and a
# bare "I'll look into it" should still get its second, structured chance.
_ENDED_TURN_MIN_CHARS = 400


def _accept_draft_enabled() -> bool:
    return os.environ.get("CHATMOCK_CLAUDE_CODE_ACCEPT_DRAFT", "").strip().lower() not in {
        "0", "false", "no", "off",
    }


def _text_delta(event: Any) -> str:
    """The answer text carried by one stream event, or an empty string."""
    if not isinstance(event, dict) or event.get("type") != "content_block_delta":
        return ""
    delta = event.get("delta")
    if isinstance(delta, dict) and delta.get("type") == "text_delta":
        text = delta.get("text")
        return text if isinstance(text, str) else ""
    return ""


class _DraftWatch:
    """Notices a finished long text answer that is about to be repeated."""

    def __init__(self) -> None:
        self.text = ""
        self.message_id: Any = None
        self.matched = False

    def note_assistant(self, frame: Dict[str, Any]) -> None:
        message = frame.get("message")
        if not isinstance(message, dict):
            return
        if message.get("id") != self.message_id:
            self.message_id, self.text = message.get("id"), ""
        for block in message.get("content") or []:
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                self.text += block["text"]

    def note_event(self, event: Any) -> None:
        if self.matched or not isinstance(event, dict):
            return
        if event.get("type") == "message_start":
            self.text = ""
        elif event.get("type") == "message_delta":
            # The model ended its turn on text alone, asking for nothing. The
            # CLI would now send the whole conversation again to have that
            # same answer restated as structured output (live 2026-11-30: a
            # 41k-token chat billed 81k, the essay generated twice).
            delta = event.get("delta")
            if (
                isinstance(delta, dict)
                and delta.get("stop_reason") == "end_turn"
                and len(self.text.strip()) >= _ENDED_TURN_MIN_CHARS
            ):
                self.matched = True
        elif event.get("type") == "content_block_start":
            block = event.get("content_block")
            if (
                isinstance(block, dict)
                and block.get("type") == "tool_use"
                and block.get("name") == "StructuredOutput"
                and len(self.text.strip()) >= _DRAFT_MIN_CHARS
            ):
                self.matched = True


class _CliProcess:
    """One running CLI.

    Usually it lives for a single model call. In a live session (see
    ``_LiveSession``) the same process is paused after a reply that calls
    Breadboard functions and picked up again with their results, so it spans
    every tool step of one Hermes turn. Each step resets what is collected
    about the step (kept frames, usage, the reply watch, the text callback).
    """

    def __init__(
        self,
        command: List[str],
        *,
        input: str,
        cwd: str,
        env: Dict[str, str],
        native_functions: "frozenset[str]" = frozenset(),
        accept_draft: bool = False,
        on_text: Any = None,
        hand_over: bool = False,
        keep_stdin: bool = False,
    ) -> None:
        self.native_functions = native_functions
        self.accept_draft = accept_draft
        self.hand_over = hand_over
        # A live CLI keeps reading stdin after its first message, so a later
        # user turn can be handed to it (see ``_continue_conversation``). It
        # then finishes a turn with a ``result`` frame instead of exiting.
        self.keep_stdin = keep_stdin
        self.turn_done = threading.Event()
        self.control: Dict[str, Dict[str, Any]] = {}
        self.control_seen = threading.Condition()
        self.stdin_lock = threading.Lock()
        self.lock = threading.Lock()
        self.kept: List[str] = []
        self.errors: List[str] = []
        self.requests_usage: List[Dict[str, Any]] = []
        self.draft = _DraftWatch()
        self.last_output = time.monotonic()
        self.native_call = threading.Event()
        # Signals when the model has finished a reply that calls Breadboard
        # functions through the MCP tools: Hermes runs those.
        self.reply = _ReplyWatch()
        self.on_text = on_text
        self.process = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=cwd,
            env=env,
        )
        self._input = input
        self.workers = [
            threading.Thread(target=target, daemon=True, name=f"claude-code-{target.__name__}")
            for target in (self._feed, self._pump_stdout, self._pump_stderr)
        ]
        for worker in self.workers:
            worker.start()

    def _feed(self) -> None:
        try:
            assert self.process.stdin is not None
            with self.stdin_lock:
                self.process.stdin.write(self._input)
                self.process.stdin.flush()
        except (OSError, ValueError):
            pass
        finally:
            if not self.keep_stdin:
                try:
                    self.process.stdin.close()  # type: ignore[union-attr]
                except (OSError, ValueError):
                    pass

    def send(self, frame: Dict[str, Any]) -> bool:
        """Write one stream-json frame to a CLI that keeps reading stdin."""
        if not self.keep_stdin or not self.alive():
            return False
        try:
            with self.stdin_lock:
                assert self.process.stdin is not None
                self.process.stdin.write(json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n")
                self.process.stdin.flush()
            return True
        except (OSError, ValueError):
            return False

    def request_control(self, request: Dict[str, Any], timeout: float = 30.0) -> Dict[str, Any] | None:
        """Send a control request (such as ``set_model``) and wait for its response."""
        request_id = f"bb_{uuid.uuid4().hex}"
        if not self.send({"type": "control_request", "request_id": request_id, "request": request}):
            return None
        deadline = time.monotonic() + timeout
        with self.control_seen:
            while request_id not in self.control:
                left = deadline - time.monotonic()
                if left <= 0 or not self.alive():
                    return None
                self.control_seen.wait(min(left, 0.5))
            return self.control.pop(request_id)

    def _pump_stdout(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            with self.lock:
                self._note_line(line)

    def _note_line(self, line: str) -> None:
        self.last_output = time.monotonic()
        if "stream_event" in line[:64]:
            try:
                frame = json.loads(line)
                if frame.get("type") == "stream_event":
                    event = frame.get("event")
                    _note_request_usage(self.requests_usage, event)
                    if self.hand_over:
                        self.reply.note_event(event)
                    if self.on_text is not None:
                        piece = _text_delta(event)
                        if piece:
                            self.on_text(piece)
                    if self.accept_draft:
                        self.draft.note_event(event)
                    return
            except (ValueError, AttributeError):
                pass
        if '"control_response"' in line:
            try:
                frame = json.loads(line)
            except ValueError:
                frame = None
            response = frame.get("response") if isinstance(frame, dict) else None
            if frame.get("type") == "control_response" and isinstance(response, dict):  # type: ignore[union-attr]
                with self.control_seen:
                    self.control[str(response.get("request_id"))] = response
                    self.control_seen.notify_all()
                return
        if self.keep_stdin and '"result"' in line:
            try:
                frame = json.loads(line)
            except ValueError:
                frame = None
            if isinstance(frame, dict) and frame.get("type") == "result":
                self.turn_done.set()
        self.kept.append(line)
        if self.accept_draft and '"assistant"' in line[:64]:
            try:
                self.draft.note_assistant(json.loads(line))
            except (ValueError, AttributeError):
                pass
        if self.native_functions and _NO_SUCH_TOOL in line:
            refused = _refused_native_tools(line)
            if refused and refused <= self.native_functions:
                self.native_call.set()

    def _pump_stderr(self) -> None:
        assert self.process.stderr is not None
        for line in self.process.stderr:
            self.last_output = time.monotonic()
            self.errors.append(line)

    def alive(self) -> bool:
        return self.process.poll() is None

    def kill(self) -> None:
        _kill_tree(self.process)

    def next_step(self, on_text: Any = None) -> None:
        """Forget the step just handed over; the next one starts clean."""
        with self.lock:
            self.kept = []
            self.errors = []
            self.requests_usage = []
            self.reply = _ReplyWatch()
            self.on_text = on_text
            self.last_output = time.monotonic()
            self.turn_done.clear()

    def wait(
        self,
        *,
        ceiling: float,
        idle_limit: float = _IDLE_TIMEOUT_SECONDS,
        cancel: "threading.Event | None" = None,
        park: bool = False,
    ) -> SimpleNamespace:
        """Run until the step ends; with ``park`` a reply that calls functions leaves the CLI running."""
        started = time.monotonic()
        try:
            while True:
                try:
                    returncode = self.process.wait(timeout=0.5)
                    break
                except subprocess.TimeoutExpired:
                    pass
                now = time.monotonic()
                if park and self.reply.handed_over.is_set():
                    return self._outcome(None, parked=True)
                if park and self.turn_done.is_set():
                    # The turn is over and the CLI is waiting for the next
                    # user message; it is kept if the answer allows it.
                    return self._outcome(None, parked=True, ended=True)
                if self.native_call.is_set() or self.draft.matched or self.reply.handed_over.is_set():
                    _kill_tree(self.process)
                    returncode = 0
                    break
                if cancel is not None and cancel.is_set():
                    raise _CliStopped("cancelled", now - started)
                if now - self.last_output >= idle_limit:
                    raise _CliStopped("idle", idle_limit)
                if now - started >= ceiling:
                    raise _CliStopped("ceiling", ceiling)
        except BaseException:
            _kill_tree(self.process)
            raise
        finally:
            if self.process.poll() is not None:
                for worker in self.workers:
                    worker.join(timeout=5)
        return self._outcome(returncode)

    def _outcome(self, returncode: Any, parked: bool = False, ended: bool = False) -> SimpleNamespace:
        with self.lock:
            drafted = self.draft.text.strip() if self.draft.matched else None
            requests_usage = list(self.requests_usage)
            if drafted and requests_usage:
                # Stopped before the request's own final count arrived, so the text
                # that was generated is counted at about four characters a token.
                written = len(self.draft.text) // 4
                requests_usage[-1]["output_tokens"] = max(
                    int(requests_usage[-1].get("output_tokens") or 0), written
                )
            return SimpleNamespace(
                returncode=0 if parked else returncode,
                stdout="".join(self.kept),
                stderr="".join(self.errors),
                requests=requests_usage,
                drafted=drafted,
                reply=self.reply if self.reply.handed_over.is_set() else None,
                live=self if parked else None,
                ended=ended,
            )


def _launch(
    command: List[str],
    *,
    input: str,
    cwd: str,
    env: Dict[str, str],
    ceiling: float,
    idle_limit: float = _IDLE_TIMEOUT_SECONDS,
    cancel: "threading.Event | None" = None,
    native_functions: "frozenset[str]" = frozenset(),
    accept_draft: bool = False,
    on_text: Any = None,
    hand_over: bool = False,
    park: bool = False,
) -> SimpleNamespace:
    """Run the CLI, stopping it only when it goes silent, hits the ceiling, or is cancelled.

    One more stop: the model often requests a Breadboard function as a native
    tool call. The CLI refuses it ("No such tool available") and the model then
    repeats the same request through StructuredOutput, a second full model
    request per tool step. When the refused name is one of ``native_functions``
    the first request already says everything, so the CLI is stopped there and
    ``_parse_cli_result`` reads the call from the frames it kept.

    With ``park`` a reply that calls Breadboard functions does not stop the
    CLI: the result's ``live`` is the still-running process, waiting in the
    tool server for the results (see ``_LiveSession``).

    The CLI runs with ``--include-partial-messages``, so every thinking and text
    delta is a stdout line: output is the liveness signal. Delta lines are not
    kept — only the frames the result parser reads.
    """
    process = _CliProcess(
        command,
        input=input,
        cwd=cwd,
        env=env,
        native_functions=native_functions,
        accept_draft=accept_draft,
        on_text=on_text,
        hand_over=hand_over,
        keep_stdin=park,
    )
    return process.wait(ceiling=ceiling, idle_limit=idle_limit, cancel=cancel, park=park)


# Live sessions: Hermes runs the tool loop and asks for one model step at a
# time. Each step used to be a fresh CLI that read the whole conversation as
# text: the model's thinking from the earlier steps of the turn was gone, so at
# high effort it worked the problem out again on every step (seen 2026-12-05:
# a highlight question took 206 s, 260 s and 412 s+ for three steps, ~25k
# thinking tokens each, while the tools in between took ~6 s). Now the CLI that
# called the functions is kept paused in the tool server; when Hermes comes
# back with their results, they are handed to that same CLI, which continues
# the turn exactly as Claude Code does on its own: interleaved thinking, the
# prompt cache, no new process. Anything that does not line up — another
# model, other functions, a message besides the results, a CLI that has gone —
# falls back to a fresh call, as before.
_DEFAULT_LIVE_TTL_SECONDS = 1200
_MAX_LIVE_SESSIONS = 8
# One tool step is one CLI turn; a live session spans the whole Hermes turn.
_LIVE_MAX_TURNS = 200
_LIVE_MARKER = "live.json"


def _live_sessions_enabled() -> bool:
    """CHATMOCK_CLAUDE_CODE_LIVE_SESSIONS=0 starts a fresh CLI on every step again."""
    return os.environ.get("CHATMOCK_CLAUDE_CODE_LIVE_SESSIONS", "").strip().lower() not in {
        "0", "false", "no", "off",
    }


def _set_cache_ttl(env: Dict[str, str]) -> None:
    """Use Anthropic's 5-minute prompt cache unless CHATMOCK_CLAUDE_CODE_CACHE_TTL=1h.

    On a subscription the CLI writes the 1-hour cache, billed at twice the
    input price; the 5-minute cache is billed at 1.25x. Cache writes were half
    of what Breadboard's Claude turns cost (ledger 2026-11-28..12-06, weighted
    at API prices): every tool result and answer is written as the chat grows,
    a cost the OpenAI route does not have. The 1-hour cache only pays off when
    a chat pauses 5-60 minutes; replaying that week, the 5-minute cache cost
    13-16% less overall, the re-writes after such pauses included. Answers do
    not change, only what the provider bills for keeping the prompt.
    """
    ttl = os.environ.get("CHATMOCK_CLAUDE_CODE_CACHE_TTL", "").strip().lower()
    if ttl in {"1h", "60m", "3600"}:
        env.pop("FORCE_PROMPT_CACHING_5M", None)
        return
    env["FORCE_PROMPT_CACHING_5M"] = "1"
    env.pop("ENABLE_PROMPT_CACHING_1H", None)


def _conversation_sessions_enabled() -> bool:
    """CHATMOCK_CLAUDE_CODE_CONVERSATION_SESSIONS=0 ends each CLI with its turn again."""
    return os.environ.get("CHATMOCK_CLAUDE_CODE_CONVERSATION_SESSIONS", "").strip().lower() not in {
        "0", "false", "no", "off",
    }


_DEFAULT_MAX_CONVERSATIONS = 3


def _max_conversations() -> int:
    """How many CLIs may wait for a user's next message at once (0 keeps none)."""
    try:
        value = int(os.environ.get("CHATMOCK_CLAUDE_CODE_MAX_CONVERSATIONS", "") or _DEFAULT_MAX_CONVERSATIONS)
    except ValueError:
        value = _DEFAULT_MAX_CONVERSATIONS
    return max(0, min(value, _MAX_LIVE_SESSIONS))


def _live_ttl_seconds() -> int:
    """How long a paused CLI waits for Hermes to come back with results."""
    return _clamped_env_seconds("CHATMOCK_CLAUDE_CODE_LIVE_TTL_SECONDS", _DEFAULT_LIVE_TTL_SECONDS, 60, 7200)


def live_call_key(name: Any, arguments: Any) -> str:
    """Must agree with ``claude_tools_mcp.call_key``."""
    return json.dumps(
        {"name": name, "arguments": arguments if isinstance(arguments, dict) else {}},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )


def _tools_key(model: str, offered: List[Dict[str, Any]]) -> str:
    digest = hashlib.sha256(model.encode("utf-8"))
    digest.update(json.dumps(offered, sort_keys=True, ensure_ascii=True).encode("utf-8"))
    return digest.hexdigest()


class _CallDirectory:
    """The CLI's working directory for one call, or for a live session once detached."""

    def __init__(self) -> None:
        self.path = tempfile.mkdtemp(prefix="breadboard-claude-")
        self.lease = SessionLease(self.path)
        self.detached = False

    def __enter__(self) -> "_CallDirectory":
        return self

    def __exit__(self, *_: Any) -> None:
        if not self.detached:
            self.close()

    def close(self) -> None:
        self.lease.close()
        shutil.rmtree(self.path, ignore_errors=True)


class _LiveSession:
    """A CLI paused in the tool server until Hermes returns the results of its calls."""

    def __init__(
        self,
        process: "_CliProcess",
        directory: "_CallDirectory",
        tools_key: str,
        native_functions: "frozenset[str]",
        account: str = "default",
        model: str = "",
        effort: str = "",
        reads_images: bool = False,
        functions_key: str = "",
    ) -> None:
        self.process = process
        # The offered functions without the model, which a later turn may change.
        self.functions_key = functions_key
        # A paused conversation's messages, one digest each, then its answer.
        self.digests: List[str] = []
        # The Claude account the paused CLI is signed in as; it cannot change mid-session.
        self.account = account
        # What the CLI was started with. A later turn on another model switches
        # it in place (``set_model``); another effort needs a new CLI.
        self.model = model
        self.effort = effort
        self.reads_images = reads_images
        self.directory = directory
        directory.detached = True
        self.tools_key = tools_key
        self.native_functions = native_functions
        self.calls: Dict[str, Dict[str, Any]] = {}
        self.step = 1
        self.expires = 0.0

    def close(self) -> None:
        self.process.kill()
        if self.directory.detached:
            self.directory.close()

    def hand_results(self, results: List[Dict[str, Any]]) -> None:
        path = Path(self.directory.path) / f"results-{self.step}.json"
        staging = path.with_suffix(".tmp")
        staging.write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")
        os.replace(staging, path)
        self.step += 1


# Keyed by the ids of the calls a paused step waits on, or, for a CLI whose
# turn has ended, by ``_conversation_key`` of the conversation it holds.
_live_sessions: Dict[Any, _LiveSession] = {}
_live_lock = threading.Lock()


def _park(session: _LiveSession, calls: List[Dict[str, Any]]) -> None:
    """Give each call an id and keep the session until Hermes answers them."""
    session.calls = {}
    session.digests = []
    for call in calls:
        call["id"] = f"call_{uuid.uuid4().hex}"
        session.calls[call["id"]] = {"name": call.get("name"), "arguments": call.get("arguments")}
    _keep(session, frozenset(session.calls))


def _is_conversation(key: Any) -> bool:
    return isinstance(key, str) and key.startswith("conversation:")


def _keep(session: _LiveSession, key: Any) -> None:
    """Hold ``session`` under ``key`` until it is claimed or expires.

    A paused CLI holds about 225 MB (measured 2026-12-06), so few are kept.
    Conversations waiting for the user's next message go first, oldest first,
    before a CLI paused inside a turn; there are at most
    ``_max_conversations()`` of them.
    """
    session.expires = time.monotonic() + _live_ttl_seconds()
    closing: List[_LiveSession] = []

    def evict(candidates: List[Any]) -> None:
        oldest = min(candidates, key=lambda held: _live_sessions[held].expires)
        closing.append(_live_sessions.pop(oldest))

    with _live_lock:
        now = time.monotonic()
        for held, other in list(_live_sessions.items()):
            if other.expires <= now or not other.process.alive():
                closing.append(_live_sessions.pop(held))
        replaced = _live_sessions.pop(key, None)
        if replaced is not None and replaced is not session:
            closing.append(replaced)
        if _is_conversation(key):
            while True:
                waiting = [held for held in _live_sessions if _is_conversation(held)]
                if not waiting or len(waiting) < _max_conversations():
                    break
                evict(waiting)
        while len(_live_sessions) >= _MAX_LIVE_SESSIONS:
            waiting = [held for held in _live_sessions if _is_conversation(held)]
            evict(waiting or list(_live_sessions))
        _live_sessions[key] = session
    for other in closing:
        other.close()
    timer = threading.Timer(_live_ttl_seconds() + 5, _expire_live)
    timer.daemon = True
    timer.start()


def _expire_live() -> None:
    closing: List[_LiveSession] = []
    with _live_lock:
        now = time.monotonic()
        for key, session in list(_live_sessions.items()):
            if session.expires <= now:
                closing.append(_live_sessions.pop(key))
    for session in closing:
        session.close()


def _tool_result_text(content: Any) -> str | None:
    """A tool message's content as text, or None when it carries more than text."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if (
                isinstance(part, dict)
                and part.get("type") in {"text", "input_text", "output_text"}
                and isinstance(part.get("text"), str)
            ):
                parts.append(part["text"])
            else:
                return None
        return "\n".join(parts)
    return None


def _claim_live(messages: List[Any], tools_key: str) -> tuple[_LiveSession, List[Dict[str, Any]]] | None:
    """The paused CLI this request continues, with the results to hand it.

    The request must end with the assistant message whose tool calls that CLI
    made, followed by exactly one tool message for each of them. A session
    that is found but cannot continue is closed here.
    """
    index = len(messages) - 1
    while index >= 0:
        message = messages[index]
        if isinstance(message, dict) and message.get("role") == "assistant" and message.get("tool_calls"):
            break
        index -= 1
    if index < 0:
        return None
    calls = messages[index].get("tool_calls")
    ids = [call.get("id") for call in calls if isinstance(call, dict)] if isinstance(calls, list) else []
    if not ids or not all(isinstance(value, str) for value in ids):
        return None
    with _live_lock:
        session = _live_sessions.pop(frozenset(ids), None)
    if session is None:
        return None
    texts: Dict[str, str] = {}
    usable = session.tools_key == tools_key and session.process.alive() and len(ids) == len(session.calls)
    for message in messages[index + 1:]:
        if not usable:
            break
        if not isinstance(message, dict) or message.get("role") != "tool":
            usable = False
            break
        call_id = message.get("tool_call_id")
        text = _tool_result_text(message.get("content"))
        if call_id not in session.calls or call_id in texts or text is None:
            usable = False
            break
        texts[call_id] = text
    if not usable or set(texts) != set(session.calls):
        session.close()
        return None
    results = [
        {
            "key": live_call_key(session.calls[call_id]["name"], session.calls[call_id]["arguments"]),
            "name": session.calls[call_id]["name"],
            "content": texts[call_id],
        }
        for call_id in ids
    ]
    return session, results


# Conversation sessions: the same idea carried across user turns. A Hermes turn
# used to end by killing its CLI, so the next user message started a fresh one
# that read the whole chat again as JSON text. Two things made that expensive
# on Anthropic's cache, which bills writes above plain input (the CLI asks for
# the 1-hour cache: 2x):
# - Everything the last turn added (each tool call and result) had been cached
#   in the live CLI in its native form, and was now written a second time in
#   its text form.
# - The cache is found again only within about 20 blocks of the request's
#   breakpoint. A turn of more than ~20 tool steps put the previous cached
#   point out of reach, and the whole chat was written again (ledger,
#   2026-12-02: 192k and 322k tokens rewritten on the first call of the turns
#   that followed 16- and 30-step turns).
# Now a CLI whose turn ended on an answer stays paused, like Claude Code's own
# interactive session or T3 Code's long-lived query per thread. When the next
# request is exactly that conversation plus that answer plus new user
# messages, only the new messages are written to the same CLI. Another model
# is switched in place (``set_model``, as T3 Code does). Anything else — an
# edited or regenerated history, other functions, another effort, an image in
# the new turn — starts a fresh CLI exactly as before.
_CONTINUABLE_ROLES = frozenset({"user", "system", "developer"})
# Hermes appends the application's per-turn context to the current user
# message when it sends it, and leaves it off that message on later turns
# (hermes-agent/agent/turn_context.py). The paused CLI keeps the copy it was
# sent, a few hundred tokens, as Claude Code keeps its own reminders; the
# newest turn's context still arrives with the newest message.
_TURN_CONTEXT = re.compile(r"(?:\n\n)?<turn_context>\n.*</turn_context>\s*\Z", re.DOTALL)


def _without_turn_context(content: Any) -> Any:
    if isinstance(content, str):
        return _TURN_CONTEXT.sub("", content)
    if isinstance(content, list) and content:
        last = content[-1]
        if isinstance(last, dict) and isinstance(last.get("text"), str) and last["text"].startswith("<turn_context>"):
            return content[:-1]
    return content


def _message_digest(message: Any) -> str:
    """What makes a message part of the conversation the model saw, as a digest."""
    if not isinstance(message, dict):
        return hashlib.sha256(json.dumps(message, default=str).encode("utf-8")).hexdigest()
    content = message.get("content")
    if message.get("role") == "user":
        content = _without_turn_context(content)
    calls = message.get("tool_calls")
    shape = {
        "role": message.get("role"),
        "content": content if content not in ("", None) else None,
        "tool_calls": [
            {
                "id": call.get("id"),
                "name": (call.get("function") or {}).get("name"),
                "arguments": (call.get("function") or {}).get("arguments"),
            }
            for call in calls if isinstance(call, dict)
        ] if isinstance(calls, list) and calls else None,
        "tool_call_id": message.get("tool_call_id"),
    }
    return hashlib.sha256(
        json.dumps(shape, sort_keys=True, ensure_ascii=True, default=str).encode("utf-8")
    ).hexdigest()


def _conversation_key(functions_key: str, digests: List[str], answer: str) -> str:
    digest = hashlib.sha256(functions_key.encode("utf-8"))
    for item in digests:
        digest.update(item.encode("ascii"))
    digest.update(b"\x00" + answer.strip().encode("utf-8"))
    return "conversation:" + digest.hexdigest()


def _report_miss(digests: List[str]) -> None:
    """Say where the closest paused conversation parted from this request.

    A continuation that never matches still works (a fresh CLI answers it),
    so without this line a broken match would only show up as quota.
    """
    with _live_lock:
        held = [session.digests for session in _live_sessions.values() if session.digests]
    if not held:
        return
    best = 0
    for known in held:
        shared = 0
        for mine, theirs in zip(digests, known):
            if mine != theirs:
                break
            shared += 1
        best = max(best, shared)
    if best < 2:
        # Another chat: agreeing on the system message alone is no near miss.
        return
    where = (
        "its history matches but the last answer differs"
        if best == len(digests)
        else f"the closest agreed on the first {best}"
    )
    eprint(f"claude-code: no paused conversation continues this request ({len(digests)} messages; {where})")


def _answer_text(message: Any) -> str | None:
    """A plain assistant answer's text, or None when it is not one."""
    if not isinstance(message, dict) or message.get("role") != "assistant" or message.get("tool_calls"):
        return None
    return _tool_result_text(message.get("content"))


def _has_image(messages: List[Any]) -> bool:
    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, list) and any(_image_part_url(part) for part in content):
            return True
    return False


def _claim_conversation(
    messages: List[Any], functions_key: str, effort: str
) -> tuple[_LiveSession, List[Any]] | None:
    """The paused CLI whose conversation this request continues, with the new messages.

    The request must be the conversation that CLI answered last, then that
    answer, then only new user (or system) messages.
    """
    index = len(messages) - 1
    while index >= 0 and isinstance(messages[index], dict) and messages[index].get("role") in _CONTINUABLE_ROLES:
        index -= 1
    tail = list(messages[index + 1:])
    if index < 0 or not tail:
        return None
    answer = _answer_text(messages[index])
    if answer is None:
        return None
    digests = [_message_digest(message) for message in messages[:index]]
    key = _conversation_key(functions_key, digests, answer)
    with _live_lock:
        session = _live_sessions.pop(key, None)
    if session is None:
        _report_miss(digests)
        return None
    if (
        not session.process.alive()
        or session.effort != effort
        or (_has_image(tail) and not session.reads_images)
    ):
        session.close()
        return None
    return session, tail


def _parkable(completed: Any, body: Dict[str, Any], native_functions: "frozenset[str]") -> bool:
    """Every Breadboard call in the reply made it into the body, so each one will get a result."""
    reply = getattr(completed, "reply", None)
    if reply is None:
        return False
    named = [call["name"] for call in reply._calls if call["name"].startswith(_MCP_PREFIX)]
    handed = body.get("structured_output", {}).get("tool_calls") or []
    return (
        bool(handed)
        and len(named) == len(handed)
        and all(name[len(_MCP_PREFIX):] in native_functions for name in named)
    )


def _body_from(
    completed: Any,
    native_functions: "frozenset[str]",
    native: bool,
) -> Dict[str, Any]:
    drafted = getattr(completed, "drafted", None)
    if drafted:
        body: Dict[str, Any] = {
            "type": "result",
            "is_error": False,
            "structured_output": {"content": drafted, "tool_calls": []},
            "usage": {},
        }
    else:
        handed = getattr(completed, "reply", None)
        body = handed.body(native_functions) if handed is not None else None
        if body is None:
            body = _parse_cli_result(
                completed.stdout, completed.stderr, completed.returncode, native_functions,
                native=native,
            )
    requests_usage = getattr(completed, "requests", None)
    if requests_usage:
        body["request_usage"] = requests_usage
    return body


def _stopped_error(exc: "_CliStopped", budget: int, budget_variable: str) -> ProviderError:
    if exc.kind == "cancelled":
        return ProviderError("The request was cancelled before Claude Code finished.")
    if exc.kind == "idle":
        return ProviderError(
            f"Claude Code stopped producing output for {exc.seconds} seconds and "
            "was stopped. Try again; if it keeps happening, check that Claude "
            "Code can reach Anthropic from this machine."
        )
    return ProviderError(
        f"Claude Code was still working after {budget} seconds and had to be "
        "stopped. Ask for a smaller piece of work, or allow more time with "
        f"{budget_variable}."
    )


def _settle(
    completed: Any,
    session: _LiveSession | None,
    native_functions: "frozenset[str]",
    native: bool,
    conversation: List[Any] | None = None,
) -> Dict[str, Any]:
    """The step's body; a CLI left paused on function calls is kept for the next step.

    A CLI whose turn ended on an answer is kept for the next user turn when
    ``conversation`` (the messages it was answering) is given.
    """
    live = getattr(completed, "live", None)
    try:
        body = _body_from(completed, native_functions, native)
    except BaseException:
        if session is not None:
            session.close()
        elif live is not None:
            live.kill()
        raise
    structured = body.get("structured_output") if isinstance(body, dict) else None
    answer = structured.get("content") if isinstance(structured, dict) else None
    if live is not None and session is not None and _parkable(completed, body, native_functions):
        _park(session, body["structured_output"]["tool_calls"])
    elif (
        live is not None
        and session is not None
        and getattr(completed, "ended", False)
        and conversation is not None
        and isinstance(answer, str)
        and answer.strip()
        and not structured.get("tool_calls")
        and _conversation_sessions_enabled()
        and _max_conversations() > 0
    ):
        session.calls = {}
        session.digests = [_message_digest(message) for message in conversation]
        _keep(session, _conversation_key(session.functions_key, session.digests, answer))
    elif session is not None:
        session.close()
    elif live is not None:
        live.kill()
    return body


def _continue_live(
    session: _LiveSession,
    results: List[Dict[str, Any]],
    *,
    ceiling: int | None,
    cancel: "threading.Event | None",
    on_text: Any,
    conversation: List[Any] | None = None,
) -> Dict[str, Any]:
    return _resume(
        session,
        lambda: session.hand_results(results),
        ceiling=ceiling, cancel=cancel, on_text=on_text, conversation=conversation,
    )


def _continue_conversation(
    session: _LiveSession,
    turns: List[Any],
    model: str,
    *,
    ceiling: int | None,
    cancel: "threading.Event | None",
    on_text: Any,
    conversation: List[Any],
) -> Dict[str, Any] | None:
    """Hand the new user turn to the CLI that answered the last one.

    Returns None, with the session closed, when the CLI cannot take it (it
    refused the model switch, or has gone); the caller then starts a fresh CLI.
    """
    upstream = pxpipe.upstream_model(model)
    if session.model != model:
        if pxpipe.is_efficient_model(model) != pxpipe.is_efficient_model(session.model):
            # The efficient route is a different base URL, fixed at launch.
            session.close()
            return None
        response = session.process.request_control({"subtype": "set_model", "model": upstream})
        if not response or response.get("subtype") != "success":
            session.close()
            return None
        session.model = model
    turns, _image_count = _extract_image_files(turns, _image_dir())
    frame = json.loads(_conversation_input(turns))

    def hand_over() -> None:
        if not session.process.send(frame):
            raise _HandOverFailed()

    try:
        return _resume(
            session, hand_over, ceiling=ceiling, cancel=cancel, on_text=on_text, conversation=conversation,
        )
    except _HandOverFailed:
        return None


class _HandOverFailed(Exception):
    """The paused CLI could not be given the next message (it has gone)."""


def _resume(
    session: _LiveSession,
    hand_over: Any,
    *,
    ceiling: int | None,
    cancel: "threading.Event | None",
    on_text: Any,
    conversation: List[Any] | None,
) -> Dict[str, Any]:
    streaming = ceiling is not None
    budget = ceiling if streaming else _request_timeout_seconds()
    budget_variable = (
        "CHATMOCK_CLAUDE_CODE_STREAM_TIMEOUT_SECONDS" if streaming else "CHATMOCK_CLAUDE_CODE_TIMEOUT_SECONDS"
    )
    session.process.next_step(on_text)
    try:
        hand_over()
        completed = session.process.wait(ceiling=budget, cancel=cancel, park=True)
    except _CliStopped as exc:
        session.close()
        raise _stopped_error(exc, budget, budget_variable) from exc
    except BaseException:
        session.close()
        raise
    try:
        return _settle(completed, session, session.native_functions, native=True, conversation=conversation)
    except ProviderError as exc:
        if exc.status_code == 429:
            # The account reached its limit partway through the turn. Record it
            # so the fresh call the caller makes next starts on another account.
            claude_profiles.mark_limited(claude_profiles.root(), session.account, getattr(exc, "reset_at", None))
        raise


def is_claude_model(model: object) -> bool:
    normalized = str(model or "").strip().lower()
    if normalized.startswith("cliproxy/"):
        normalized = normalized.split("/", 1)[1]
    return normalized.startswith("claude-")


def claude_executable_candidates(env: Dict[str, str] | None = None) -> List[Path]:
    """Every fixed location the official CLI installs to, most specific first.

    This list mirrors ``fixedClaudeCommand`` in the dashboard's Claude account
    worker, which is what decides that Claude Code is "installed". The two must
    agree: the worker once found the CLI under a managed home
    (``%APPDATA%\\SPB_Data\\.local\\bin``) that this probe never looked at, so the
    dashboard offered Claude models the gateway then refused with "not
    installed". ChatMock runs on a closed PATH under the runtime, so ``which``
    alone cannot be relied on.
    """
    env = os.environ if env is None else env
    name = "claude.exe" if os.name == "nt" else "claude"
    candidates: List[Path] = []
    configured = (env.get("CLAUDE_CLI_PATH") or "").strip()
    if configured:
        candidates.append(Path(configured))
    homes: List[Path] = []
    for variable in ("USERPROFILE", "HOME"):
        value = (env.get(variable) or "").strip()
        if value and Path(value) not in homes:
            homes.append(Path(value))
    try:
        if Path.home() not in homes:
            homes.append(Path.home())
    except (RuntimeError, OSError):
        pass
    for home in homes:
        candidates.append(home / ".local" / "bin" / name)
        if os.name != "nt":
            candidates.append(home / ".claude" / "local" / "claude")
    if os.name == "nt":
        app_data = (env.get("APPDATA") or "").strip()
        local_app_data = (env.get("LOCALAPPDATA") or "").strip()
        if app_data:
            # Managed Windows profiles relocate HOME under APPDATA.
            candidates.append(Path(app_data) / "SPB_Data" / ".local" / "bin" / name)
            candidates.append(Path(app_data) / "npm" / "claude.cmd")
        if local_app_data:
            candidates.append(Path(local_app_data) / "Programs" / "claude" / name)
    elif os.sys.platform == "darwin":
        candidates.extend([Path("/opt/homebrew/bin/claude"), Path("/usr/local/bin/claude")])
    else:
        candidates.append(Path("/usr/local/bin/claude"))
    seen: set[str] = set()
    unique: List[Path] = []
    for candidate in candidates:
        key = str(candidate).lower() if os.name == "nt" else str(candidate)
        if key not in seen:
            seen.add(key)
            unique.append(candidate)
    return unique


def _claude_executable() -> str:
    configured = os.environ.get("CLAUDE_CLI_PATH", "").strip()
    executable = shutil.which(configured) if configured else None
    if not executable:
        executable = next(
            (str(path) for path in claude_executable_candidates() if path.is_file()),
            None,
        )
    if not executable:
        executable = shutil.which("claude")
    if executable:
        return executable
    raise ProviderError(
        "Claude Code is not installed or is not on Breadboard's PATH. "
        "Install the official Claude Code CLI and run `claude auth login`, "
        "or set CLAUDE_CLI_PATH to the claude executable."
    )


_IMAGE_EXTENSIONS = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}


def _image_part_url(part: Any) -> str | None:
    """Return the URL when ``part`` is an image content part, else None."""
    if not isinstance(part, dict):
        return None
    kind = part.get("type")
    if kind == "image_url":
        image_url = part.get("image_url")
        if isinstance(image_url, dict):
            return str(image_url.get("url") or "")
        if isinstance(image_url, str):
            return image_url
    if kind == "input_image":
        image_url = part.get("image_url")
        if isinstance(image_url, str):
            return image_url
    return None


_IMAGE_RETENTION_SECONDS = 60 * 60


def _image_dir() -> Path:
    """The one folder attached images are written to for the CLI's Read tool."""
    return Path(tempfile.gettempdir()) / "breadboard-claude-images"


def _store_image(directory: Path, data: bytes, suffix: str) -> Path:
    """Write an image under a name derived from its bytes and return the path.

    The same image gets the same path on every call, so the turn that points
    at it reads the same each time. Copies not used for an hour are removed;
    a conversation that is still going rewrites its images on its next call.
    """
    directory.mkdir(parents=True, exist_ok=True)
    now = time.time()
    try:
        for stale in directory.iterdir():
            if now - stale.stat().st_mtime > _IMAGE_RETENTION_SECONDS:
                stale.unlink(missing_ok=True)
    except OSError:
        pass
    path = directory / f"attachment-{hashlib.sha256(data).hexdigest()[:20]}{suffix}"
    try:
        if path.is_file() and path.stat().st_size == len(data):
            os.utime(path, None)
            return path
    except OSError:
        pass
    partial = path.with_name(f"{path.name}.{uuid.uuid4().hex}.part")
    partial.write_bytes(data)
    os.replace(partial, path)
    return path


def _extract_image_files(
    messages: List[Any], image_dir: "str | Path"
) -> tuple[List[Any], int]:
    """Replace image content parts with files the CLI's Read tool can view.

    The conversation reaches the CLI as stdin prompt text, so a data URL kept
    inline arrives as tens of thousands of tokens of base64 the model can only
    describe, never see. Claude Code's Read tool renders image files natively,
    so the bytes are written to ``image_dir`` and the part becomes a pointer.
    The pointer must read the same on every call of a conversation: a path
    inside the CLI's per-call directory changed each time, and a turn whose
    text changes stops the provider cache reading back anything after it.
    Copy-on-write: the caller's payload is shared with dispatch's failover
    chain, which must keep the original image parts for non-CLI substitutes.
    """
    extracted = 0
    out: List[Any] = []
    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, list) or all(
            _image_part_url(part) is None for part in content
        ):
            out.append(message)
            continue
        parts: List[Any] = []
        for part in content:
            url = _image_part_url(part)
            if url is None:
                parts.append(part)
                continue
            replacement = "[image attachment unavailable]"
            if url.startswith("data:"):
                header, _, encoded = url.partition(",")
                media_type = header[5:].split(";", 1)[0].strip().lower()
                try:
                    data = base64.b64decode(encoded)
                except ValueError:
                    data = b""
                if data:
                    extracted += 1
                    suffix = _IMAGE_EXTENSIONS.get(media_type, ".png")
                    path = _store_image(Path(image_dir), data, suffix)
                    replacement = (
                        f"[Attached image {extracted}: view it with the Read tool at {path}]"
                    )
            elif url:
                replacement = f"[image at {url} — remote fetch is unavailable]"
            parts.append({"type": "text", "text": replacement})
        out.append({**message, "content": parts})
    return out, extracted


def _function_tools(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    tools = payload.get("tools")
    if not isinstance(tools, list):
        return out
    for tool in tools:
        function = tool.get("function") if isinstance(tool, dict) else None
        name = function.get("name") if isinstance(function, dict) else None
        if not isinstance(name, str) or not name.strip():
            continue
        parameters = function.get("parameters")
        out.append(
            {
                "name": name.strip(),
                "description": str(function.get("description") or ""),
                "parameters": (
                    parameters
                    if isinstance(parameters, dict)
                    else {"type": "object", "properties": {}}
                ),
            }
        )
    return out


def _tool_choice(payload: Dict[str, Any], available: List[str]) -> tuple[List[str], bool, bool]:
    """Return (allowed names, tools required, tools forbidden)."""
    choice = payload.get("tool_choice", "auto")
    if choice == "none" or not available:
        return available, False, True
    if choice == "required":
        return available, True, False
    if isinstance(choice, dict):
        function = choice.get("function")
        name = function.get("name") if isinstance(function, dict) else None
        if isinstance(name, str) and name in available:
            return [name], True, False
    return available, False, False


def _output_schema(payload: Dict[str, Any], tools: List[Dict[str, Any]]) -> Dict[str, Any]:
    names = [tool["name"] for tool in tools]
    allowed, required, forbidden = _tool_choice(payload, names)
    name_schema: Dict[str, Any] = {"type": "string"}
    if allowed:
        name_schema["enum"] = allowed

    tool_calls: Dict[str, Any] = {
        "type": "array",
        "items": {
            "type": "object",
            "properties": {
                "name": name_schema,
                "arguments": {"type": "object"},
            },
            "required": ["name", "arguments"],
            "additionalProperties": False,
        },
        "maxItems": 0 if forbidden else _MAX_TOOL_CALLS,
    }
    if required:
        tool_calls["minItems"] = 1

    return {
        "type": "object",
        "properties": {
            "content": {"type": "string"},
            "tool_calls": tool_calls,
        },
        "required": ["content", "tool_calls"],
        "additionalProperties": False,
    }


_SYSTEM_ROLES = ("system", "developer")


def _split_conversation(messages: List[Any]) -> tuple[str, List[Any]]:
    """Split off the conversation's leading system text from its turns.

    The leading system message is the same on every call of a conversation, so
    it belongs in the CLI's system prompt, which Anthropic caches. Left inside
    the conversation it was re-billed in full on every step of the tool loop.
    Only plain-text system messages at the very start move; anything later, or
    in a shape other than text, stays in the conversation where it was.
    """
    lead: List[str] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        if not isinstance(message, dict) or message.get("role") not in _SYSTEM_ROLES:
            break
        content = message.get("content")
        if not isinstance(content, str):
            break
        if content.strip():
            lead.append(content)
        index += 1
    return "\n\n".join(lead), list(messages[index:])


# Shared system prefix. The CLI caches its whole system prompt as one block
# (tested 2026-12-06: no cache point inside it, also not with
# --append-system-prompt), so a chat whose system message differs anywhere
# from the last one wrote all of it again: ledger, a new chat's first call read
# ~21k cached tokens and wrote ~40k. What differs between chats (persona,
# preferences, plan mode, the sections chosen for its tools) is not knowable
# here, so the boundary is learned: the system prompt keeps the longest run of
# leading paragraphs this message shares with earlier chats' system messages,
# and the rest opens the conversation as a system turn, word for word. Each
# system message keeps the split it got the first time, so a chat never moves
# its own cached prefix. Only hashes are stored.
_SPLITS_FILE = "claude_code_system_splits.json"
_SPLIT_MIN_CHARS = 4000
_SPLIT_MEMORY = 96
_split_lock = threading.Lock()
_split_state: Dict[str, Any] | None = None


def _split_path() -> Path:
    from ..utils import get_home_dir

    return Path(get_home_dir()) / _SPLITS_FILE


def _split_store() -> Dict[str, Any]:
    global _split_state
    if _split_state is None:
        try:
            loaded = json.loads(_split_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            loaded = {}
        known = loaded.get("known") if isinstance(loaded, dict) else None
        chosen = loaded.get("chosen") if isinstance(loaded, dict) else None
        _split_state = {
            "known": [entry for entry in known if isinstance(entry, list)] if isinstance(known, list) else [],
            "chosen": chosen if isinstance(chosen, dict) else {},
        }
    return _split_state


def _shared_system_enabled() -> bool:
    """CHATMOCK_CLAUDE_CODE_SHARED_SYSTEM=0 keeps the whole system message in the system prompt."""
    return os.environ.get("CHATMOCK_CLAUDE_CODE_SHARED_SYSTEM", "").strip().lower() not in {
        "0", "false", "no", "off",
    }


def _shared_system_split(system: str) -> tuple[str, str]:
    """(the part kept in the CLI's system prompt, the part that opens the conversation)."""
    if not system or not _shared_system_enabled():
        return system, ""
    paragraphs = system.split("\n\n")
    running = hashlib.sha256()
    prefixes: List[str] = []
    for index, paragraph in enumerate(paragraphs):
        running.update((("\n\n" if index else "") + paragraph).encode("utf-8"))
        prefixes.append(running.copy().hexdigest()[:24])
    whole = prefixes[-1]
    with _split_lock:
        store = _split_store()
        count = store["chosen"].get(whole)
        if not isinstance(count, int) or not 0 < count <= len(paragraphs):
            count = len(paragraphs)
            best = 0
            for known in store["known"]:
                if known[-1:] == [whole]:
                    continue
                shared = 0
                for mine, theirs in zip(prefixes, known):
                    if mine != theirs:
                        break
                    shared += 1
                best = max(best, shared)
            if 0 < best < count and len("\n\n".join(paragraphs[:best])) >= _SPLIT_MIN_CHARS:
                count = best
            store["chosen"][whole] = count
            if len(store["chosen"]) > _SPLIT_MEMORY * 4:
                for stale in list(store["chosen"])[: len(store["chosen"]) - _SPLIT_MEMORY * 4]:
                    store["chosen"].pop(stale, None)
            store["known"] = [prefixes, *[known for known in store["known"] if known[-1:] != [whole]]][:_SPLIT_MEMORY]
            try:
                path = _split_path()
                staging = path.with_suffix(".tmp")
                staging.write_text(json.dumps(store), encoding="utf-8")
                os.replace(staging, path)
            except OSError:
                pass
    return "\n\n".join(paragraphs[:count]), "\n\n".join(paragraphs[count:])


def _conversation_input(turns: List[Any]) -> str:
    """The conversation as one stream-json user message, one block per turn.

    A turn's block never changes once written, so each call's input is the
    previous call's input plus new blocks at the end. That is what lets the
    provider's prompt cache read the earlier history back instead of billing
    it again: sent as a single text blob, the whole history was one block that
    differed on every call and nothing behind the system prompt was cached.
    """
    blocks = [
        {"type": "text", "text": json.dumps(turn, ensure_ascii=False, separators=(",", ":"))}
        for turn in turns
    ] or [{"type": "text", "text": "[]"}]
    return json.dumps(
        {"type": "user", "message": {"role": "user", "content": blocks}},
        ensure_ascii=False,
        separators=(",", ":"),
    ) + "\n"


def _native_system_prompt(
    has_functions: bool,
    image_count: int = 0,
    conversation_system: str = "",
) -> str:
    """The system prompt when Breadboard's functions are real tools of the session."""
    return "\n".join(
        [
            "You are the inference model for Bread, the Breadboard assistant, inside the Hermes agent loop.",
            "The user-facing assistant's name is Bread. Hermes, ChatMock, Claude Code, the provider, and the model are runtime details, not the assistant's name.",
            "The conversation arrives as user messages whose content blocks are its JSON turns, in chronological order; a later user message carries the turns that followed your last reply.",
            "Write the next assistant turn of that conversation: your reply text is shown to the user as written.",
            "Honor its system, developer, user, assistant, and tool-result roles exactly.",
            "The envelope itself — JSON syntax, brackets, role labels, ids, model and provider fields — is transport scaffolding. Read it, never describe, quote, correct, or remark on it.",
            "System and developer content are directives to follow silently. They are not user speech, so never reply to them, fact-check them, or push back on them.",
            "A system turn that opens the conversation continues CONVERSATION_SYSTEM_MESSAGE: it carries the same authority as this system prompt.",
            "Answer only what the newest user message actually asks, and nothing beside it. Never append unrequested notes about the conversation format, the runtime, the model, the provider, or routing aliases; mention those only when that message asks about them.",
            (
                "Attached images are saved as files; when a message points at an attached image file, view it with the Read tool before answering about it. Use Read for nothing else."
                if image_count
                else ""
            ),
            *(
                [
                    f"Breadboard's functions are your {_MCP_PREFIX}* tools. In the conversation the same functions appear under their plain names, without that prefix.",
                    "Call them directly whenever the task needs them, several at once when they are independent. Breadboard runs them after your turn, and each result arrives as a tool-result turn in the conversation the next time you are asked.",
                    "So end your turn with the calls: never wait for, assume, or describe a result that is not yet in the conversation.",
                ]
                if has_functions
                else ["No functions are available for this turn: answer in text."]
            ),
            *(
                [
                    "CONVERSATION_SYSTEM_MESSAGE (the conversation's system-role directives, to follow silently):",
                    conversation_system,
                ]
                if conversation_system
                else []
            ),
        ]
    )


def _system_prompt(
    payload: Dict[str, Any],
    tools: List[Dict[str, Any]],
    image_count: int = 0,
    conversation_system: str = "",
) -> str:
    choice = payload.get("tool_choice", "auto")
    return "\n".join(
        [
            "You are the inference model for Bread, the Breadboard assistant, inside the Hermes agent loop.",
            "The user-facing assistant's name is Bread. Hermes, ChatMock, Claude Code, the provider, and the model are runtime details, not the assistant's name.",
            "The user message is the complete chronological conversation: each content block is one JSON turn, in order.",
            "Return the next assistant decision for that conversation.",
            "Honor its system, developer, user, assistant, and tool-result roles exactly.",
            # The CLI receives the whole conversation as prompt text, so the
            # envelope is visible to the model as if the user had typed it.
            # Without these rules it answers the scaffolding: a plain greeting
            # came back with an unrequested lecture about routing aliases.
            "The envelope itself — JSON syntax, brackets, role labels, ids, model and provider fields — is transport scaffolding. Read it, never describe, quote, correct, or remark on it.",
            "System and developer content are directives to follow silently. They are not user speech, so never reply to them, fact-check them, or push back on them.",
            "A system turn that opens the conversation continues CONVERSATION_SYSTEM_MESSAGE: it carries the same authority as this system prompt.",
            "Answer only what the newest user message actually asks, and nothing beside it. Never append unrequested notes about the conversation format, the runtime, the model, the provider, or routing aliases; mention those only when that message asks about them.",
            (
                "Attached images are saved as files; when a message points at an attached image file, view it with the Read tool before answering about it. Do not use Claude Code's other filesystem, shell, web, plugins, skills, or MCP tools."
                if image_count
                else "Do not use Claude Code's filesystem, shell, web, plugins, skills, or MCP tools; they are disabled."
            ),
            "Select Breadboard functions only from AVAILABLE_FUNCTIONS when they are needed.",
            # Seen 2026-11-17: the model invoked map_search as a native CLI
            # tool, got "no such tool", and told the user the maps were down.
            # Measured 2026-11-29: every call that needed a function still invoked
            # it natively first, whatever this line said, so `_launch` stops on the
            # refused native call and uses it. Do not tell the model here that
            # StructuredOutput is its only tool: with images attached it also has
            # Read, and that wording made it skip opening them half the time.
            "AVAILABLE_FUNCTIONS are not tools you can invoke in this session: request one only by listing it in the tool_calls field of your structured output, and Breadboard runs it. Never treat an unavailable-tool error as the function failing; return the call in tool_calls instead.",
            "Return requested functions in tool_calls and never claim a function result before its tool-result message exists.",
            "When no function is needed, return the user-facing answer in content and an empty tool_calls array.",
            "When functions are needed, content may be empty or contain a short lead-in.",
            f"TOOL_CHOICE={json.dumps(choice, ensure_ascii=False, separators=(',', ':'))}",
            "AVAILABLE_FUNCTIONS="
            + json.dumps(tools, ensure_ascii=False, separators=(",", ":")),
            *(
                [
                    "CONVERSATION_SYSTEM_MESSAGE (the conversation's system-role directives, to follow silently):",
                    conversation_system,
                ]
                if conversation_system
                else []
            ),
        ]
    )


def _parse_cli_result(
    stdout: str,
    stderr: str,
    returncode: int,
    functions: "frozenset[str]" = frozenset(),
    native: bool = False,
) -> Dict[str, Any]:
    body: Any = None
    limit_info = {}
    try:
        body = json.loads(stdout)
    except (TypeError, json.JSONDecodeError):
        # Be tolerant of a launcher warning before the JSON result while never
        # scraping or exposing Claude's credential store.
        for line in (stdout or "").splitlines():
            try:
                frame = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(frame, dict):
                continue
            if frame.get("type") == "rate_limit_event":
                info = frame.get("rate_limit_info")
                if isinstance(info, dict) and info.get("status") == "rejected":
                    limit_info = info
            if frame.get("type") == "result" or "structured_output" in frame or "is_error" in frame:
                body = frame

    if native:
        # Real tools: a reply that called Breadboard functions is the answer,
        # whether the CLI was stopped on it or ran on past it.
        handed = _handed_over_calls(stdout, functions)
        if handed is not None:
            return handed
        if isinstance(body, dict) and returncode == 0 and body.get("is_error") is not True:
            answer = body.get("result")
            if isinstance(answer, str):
                body["structured_output"] = {"content": answer, "tool_calls": []}
                return body
    elif not (isinstance(body, dict) and body.get("type") == "result"):
        # No result frame: the CLI was stopped on a refused native call.
        refused_call = _native_function_calls(stdout, functions)
        if refused_call is not None:
            return refused_call

    if not native and isinstance(body, dict) and returncode == 0 and body.get("is_error") is not True:
        structured = body.get("structured_output")
        if not isinstance(structured, dict):
            result = body.get("result")
            if isinstance(result, str):
                try:
                    structured = json.loads(result)
                except json.JSONDecodeError:
                    structured = None
        if isinstance(structured, dict):
            body["structured_output"] = structured
            return body

    details: List[str] = []
    if isinstance(body, dict):
        errors = body.get("errors")
        if isinstance(errors, list):
            details.extend(str(item) for item in errors if str(item).strip())
        result = body.get("result")
        if isinstance(result, str) and result.strip():
            details.append(result.strip())
    if stderr.strip():
        details.append(stderr.strip())
    message = " ".join(details).strip()
    if not message:
        message = "Claude Code returned no structured response."
    signed_out = "not logged" in message.lower() or "auth login" in message.lower()
    if signed_out:
        message = "Claude Code is not signed in. Run `claude auth login`, then refresh Breadboard."
    failed = returncode != 0 or (isinstance(body, dict) and body.get("is_error") is True)
    if failed and (signed_out or claude_profiles.AUTH_MESSAGE.search(message)
                   or (isinstance(body, dict) and (body.get("error") == "authentication_failed"
                                                   or body.get("api_error_status") == 401))):
        # This account's sign-in was refused; the caller tries the next one.
        raise ProviderError(message[:2000], status_code=401)
    if failed and (limit_info or claude_profiles.LIMIT_MESSAGE.search(message)
                   or (isinstance(body, dict) and body.get("error") == "rate_limit")):
        error = ProviderError(message[:2000], status_code=429)
        info = limit_info or (body.get("rate_limit_info") if isinstance(body, dict) else {})
        reset = info.get("resetsAt") if isinstance(info, dict) else None
        error.reset_at = reset * 1000 if isinstance(reset, (float, int)) else None
        raise error
    raise ProviderError(message[:2000])


def _run_cli(
    payload: Dict[str, Any],
    model: str,
    *,
    ceiling: int | None = None,
    cancel: "threading.Event | None" = None,
    on_text: Any = None,
) -> Dict[str, Any]:
    executable = _claude_executable()
    tools = _function_tools(payload)
    schema = _output_schema(payload, tools)
    messages = payload.get("messages")
    if not isinstance(messages, list):
        messages = []

    original_messages = messages
    with _CallDirectory() as call_directory:
        temp_dir = call_directory.path
        image_dir = _image_dir()
        messages, image_count = _extract_image_files(messages, image_dir)
        conversation_system, turns = _split_conversation(messages)
        conversation_system, chat_system = _shared_system_split(conversation_system)
        if chat_system:
            # This chat's own directives open the conversation, unchanged.
            turns = [{"role": "system", "content": chat_system}, *turns]
        allowed, _required, forbidden = _tool_choice(payload, [tool["name"] for tool in tools])
        native_functions = frozenset() if forbidden else frozenset(allowed)
        # Real tools whenever the model is free to choose. A caller that
        # requires a function (or one function) keeps the structured-output
        # path, which is the only way to force that through the CLI.
        native = (
            not _required
            and _native_tools_enabled()
            and _can_serve_natively(sorted(native_functions))
        )
        offered = [tool for tool in tools if tool["name"] in native_functions] if native else []
        live = bool(offered) and _live_sessions_enabled()
        tools_key = _tools_key(model, offered)
        functions_key = _tools_key("", offered)
        effort = str(payload.get("reasoning_effort") or "").strip().lower()
        if effort not in {"low", "medium", "high", "xhigh", "max"}:
            effort = ""
        if live:
            claimed = _claim_live(original_messages, tools_key)
            if claimed is not None:
                try:
                    return _continue_live(
                        *claimed, ceiling=ceiling, cancel=cancel, on_text=on_text,
                        conversation=original_messages,
                    )
                except ProviderError as exc:
                    if exc.status_code not in (401, 429):
                        raise
                    # Limited mid-turn: answer this step with a fresh call on
                    # the next account (it reads the whole conversation, as
                    # every step did before live sessions) instead of failing it.
            else:
                resumed = _claim_conversation(original_messages, functions_key, effort)
                if resumed is not None:
                    session, new_turns = resumed
                    try:
                        body = _continue_conversation(
                            session, new_turns, model, ceiling=ceiling, cancel=cancel,
                            on_text=on_text, conversation=original_messages,
                        )
                    except ProviderError as exc:
                        if exc.status_code not in (401, 429):
                            raise
                        # As above: the next account answers with a fresh call.
                        if exc.status_code == 429:
                            claude_profiles.mark_limited(
                                claude_profiles.root(), session.account, getattr(exc, "reset_at", None)
                            )
                        body = None
                    if body is not None:
                        return body
        prompt_path = Path(temp_dir) / "system-prompt.txt"
        prompt_path.write_text(
            _native_system_prompt(bool(offered), image_count, conversation_system)
            if native
            else _system_prompt(payload, tools, image_count, conversation_system),
            encoding="utf-8",
        )
        mcp_arguments: List[str] = []
        if offered:
            tools_path = Path(temp_dir) / "functions.json"
            tools_path.write_text(json.dumps(offered, ensure_ascii=False), encoding="utf-8")
            if live:
                # Tells the tool server to hold calls for the results instead
                # of answering them (see ``claude_tools_mcp.LiveResults``).
                (Path(temp_dir) / _LIVE_MARKER).write_text(
                    json.dumps({"hold_seconds": _live_ttl_seconds()}), encoding="utf-8"
                )
            config_path = Path(temp_dir) / "mcp.json"
            config_path.write_text(
                json.dumps({"mcpServers": {_MCP_SERVER: {
                    "type": "stdio",
                    # The interpreter ChatMock itself runs on: the runtime's
                    # PATH is closed, so nothing is looked up by name.
                    "command": sys.executable,
                    "args": ["-I", str(_MCP_SCRIPT), str(tools_path)],
                }}}),
                encoding="utf-8",
            )
            mcp_arguments = ["--mcp-config", str(config_path), "--allowedTools", f"mcp__{_MCP_SERVER}"]
        try:
            prompt_path.chmod(0o600)
        except OSError:
            pass

        command = [
            executable,
            "-p",
            "--model",
            # `claude-fable-5-efficient` names a Breadboard route, not a model
            # the CLI could ask for; it is served by plain Fable through the
            # pxpipe proxy configured below.
            pxpipe.upstream_model(model),
            # Streamed frames (with every partial delta) are what tell a CLI
            # that is still generating apart from one that is stuck; see
            # ``_launch``. They also carry the rate-limit events the account
            # rotation below reads.
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            # Structured output is implemented as an SDK tool round-trip. Give
            # it room to validate/retry without enabling an autonomous tool
            # loop; each attached image costs one more Read round-trip.
            "--max-turns",
            str(_LIVE_MAX_TURNS) if live else "8" if image_count else "5",
            # Read is the one tool the CLI may use, and only when images were
            # extracted above: it is how the model gets pixels instead of
            # base64 prompt text. cwd is the throwaway temp_dir.
            "--tools",
            "Read" if image_count else "",
            # The images live outside the CLI's throwaway cwd; let Read reach them.
            *(["--add-dir", str(image_dir)] if image_count else []),
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--no-session-persistence",
            "--system-prompt-file",
            str(prompt_path),
            *(
                mcp_arguments
                if native
                else ["--json-schema", json.dumps(schema, ensure_ascii=False, separators=(",", ":"))]
            ),
        ]
        if effort:
            command[4:4] = ["--effort", effort]
        env = os.environ.copy()
        for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
                    *claude_profiles.HOST_SESSION_VARIABLES):
            env.pop(key, None)
        env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
        env["NO_COLOR"] = "1"
        # The CLI would otherwise hide a large tool list behind its own tool
        # search, and the model would have to look each function up first.
        env["ENABLE_TOOL_SEARCH"] = "false"
        _set_cache_ttl(env)
        if live:
            # A paused call is answered when Hermes returns, which can take
            # as long as the session is kept; the CLI must not give up first.
            env["MCP_TOOL_TIMEOUT"] = str((_live_ttl_seconds() + 60) * 1000)
        if pxpipe.is_efficient_model(model):
            # The whole of the efficient route: the CLI sends its request to a
            # loopback proxy that images the bulky parts before forwarding them
            # to Anthropic. The subscription credential still belongs to Claude
            # Code and travels untouched — pxpipe passes its OAuth bearer
            # through rather than holding a key of its own.
            env["ANTHROPIC_BASE_URL"] = pxpipe.base_url()
        streaming = ceiling is not None
        budget = ceiling if streaming else _request_timeout_seconds()
        budget_variable = (
            "CHATMOCK_CLAUDE_CODE_STREAM_TIMEOUT_SECONDS"
            if streaming
            else "CHATMOCK_CLAUDE_CODE_TIMEOUT_SECONDS"
        )
        cli_input = _conversation_input(turns)
        request_key = _request_key(model, command, cli_input)
        repeated = _recent_ceiling_stop(request_key)
        if repeated:
            raise ProviderError(
                repeated + " The same request was just tried and is not being repeated."
            )
        directory = claude_profiles.root()
        deadline = time.monotonic() + budget
        last_limit = None
        last_auth = None
        accounts = claude_profiles.candidates(directory)
        for account in accounts:
            attempt_env = env.copy()
            if account != "default" or "CLAUDE_CONFIG_DIR" in attempt_env:
                # Also for the default account: an inherited CLAUDE_CONFIG_DIR
                # may name one pooled account's folder rather than the pool.
                attempt_env["CLAUDE_CONFIG_DIR"] = str(claude_profiles.config_dir(directory, account))
            try:
                completed = _launch(
                    command,
                    input=cli_input,
                    cwd=temp_dir,
                    env=attempt_env,
                    ceiling=max(0.0, deadline - time.monotonic()),
                    cancel=cancel,
                    native_functions=frozenset() if native else native_functions,
                    # Not when a function is required: the answer must then
                    # carry one, so a text-only draft is never the whole of it.
                    accept_draft=not native and not _required and _accept_draft_enabled(),
                    on_text=on_text,
                    hand_over=bool(offered),
                    park=live,
                )
                paused = getattr(completed, "live", None)
                session = (
                    _LiveSession(
                        paused, call_directory, tools_key, native_functions, account,
                        model=model, effort=effort, reads_images=bool(image_count),
                        functions_key=functions_key,
                    )
                    if paused is not None
                    else None
                )
                if session is not None:
                    # The session runs in this call's directory, which the
                    # next account's attempt still needs if this one fails
                    # (2026-12-06: a limited answer closed the session, took
                    # the directory along, and the next launch failed with
                    # "directory name is invalid"). The call keeps it until
                    # the session is actually kept.
                    call_directory.detached = False
                body = _settle(completed, session, native_functions, native, conversation=original_messages)
                if session is not None:
                    with _live_lock:
                        kept = any(held is session for held in _live_sessions.values())
                    call_directory.detached = kept
                return body
            except ProviderError as exc:
                if exc.status_code == 401:
                    # A revoked or invalidated sign-in on this folder must not
                    # end the request while another account can answer it.
                    last_auth = exc
                    continue
                if exc.status_code != 429:
                    raise
                claude_profiles.mark_limited(directory, account, getattr(exc, "reset_at", None))
                last_limit = exc
            except _CliStopped as exc:
                error = _stopped_error(exc, budget, budget_variable)
                if exc.kind == "ceiling":
                    _remember_ceiling_stop(request_key, str(error))
                raise error from exc
            except OSError as exc:
                raise ProviderError(f"Claude Code could not be started: {exc}") from exc
        if last_limit:
            raise last_limit
        if last_auth and len(accounts) == 1:
            raise last_auth
        if last_auth:
            raise ProviderError(
                "Claude's sign-in was refused for every available account. Reconnect the account in Settings.",
                status_code=401,
            ) from last_auth
        if not claude_profiles.candidates(directory, include_resting=True):
            raise ProviderError("Claude Code is signed out. Connect an Anthropic account in Settings.", status_code=401)
        raise ProviderError("All Claude accounts have reached their usage limit. Check retry times in Settings.", status_code=429)


def _usage_counts(raw: Any) -> tuple[int, int, int, int, int]:
    """(plain input, cache read, cache write, output, thinking) of one usage object."""
    raw = raw if isinstance(raw, dict) else {}
    details = raw.get("output_tokens_details")
    thinking = details.get("thinking_tokens") if isinstance(details, dict) else 0
    return (
        int(raw.get("input_tokens") or 0),
        int(raw.get("cache_read_input_tokens") or 0),
        int(raw.get("cache_creation_input_tokens") or 0),
        int(raw.get("output_tokens") or 0),
        int(thinking or 0),
    )


def _usage(body: Dict[str, Any]) -> Dict[str, Any]:
    """Usage in the OpenAI shape, sized the way the caller reads it.

    Hermes takes ``prompt_tokens`` as the size of the conversation and starts
    summarising once it passes the threshold. The CLI's ``result`` frame sums
    every model request the call made, so a call that needed two requests
    reported the conversation at twice its size: Hermes then summarised a chat
    that was nowhere near full, which also rewrote the history and threw away
    the provider's cache of it. ``prompt_tokens`` is therefore the input of the
    last request alone. What the account was actually charged across all
    requests is kept beside it under ``billed`` for the usage ledger.
    """
    requests_usage = body.get("request_usage")
    if isinstance(requests_usage, list) and requests_usage:
        counts = [_usage_counts(entry) for entry in requests_usage]
    else:
        counts = [_usage_counts(body.get("usage"))]
    input_tokens, cache_read, cache_write, _output, _thinking = counts[-1]
    prompt_tokens = input_tokens + cache_read + cache_write
    output_tokens = sum(entry[3] for entry in counts)
    thinking_tokens = sum(entry[4] for entry in counts)
    usage: Dict[str, Any] = {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": output_tokens,
        "total_tokens": prompt_tokens + output_tokens,
        "prompt_tokens_details": {"cached_tokens": cache_read, "cache_write_tokens": cache_write},
    }
    if thinking_tokens:
        usage["completion_tokens_details"] = {"reasoning_tokens": thinking_tokens}
    if len(counts) > 1:
        usage["billed"] = {
            "model_requests": len(counts),
            "prompt_tokens": sum(entry[0] + entry[1] + entry[2] for entry in counts),
            "cached_tokens": sum(entry[1] for entry in counts),
            "cache_write_tokens": sum(entry[2] for entry in counts),
        }
    return usage


def _completion(body: Dict[str, Any], public_model: str) -> Dict[str, Any]:
    structured = body["structured_output"]
    content = structured.get("content")
    if not isinstance(content, str):
        content = ""
    raw_calls = structured.get("tool_calls")
    tool_calls: List[Dict[str, Any]] = []
    if isinstance(raw_calls, list):
        for raw in raw_calls:
            if not isinstance(raw, dict):
                continue
            name = raw.get("name")
            arguments = raw.get("arguments")
            if not isinstance(name, str) or not isinstance(arguments, dict):
                continue
            call_id = raw.get("id")
            tool_calls.append(
                {
                    # A paused live session is found again by these ids.
                    "id": call_id if isinstance(call_id, str) and call_id else f"call_{uuid.uuid4().hex}",
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": json.dumps(
                            arguments, ensure_ascii=False, separators=(",", ":")
                        ),
                    },
                }
            )

    message: Dict[str, Any] = {
        "role": "assistant",
        "content": content or None,
    }
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": public_model,
        "choices": [
            {
                "index": 0,
                "message": message,
                "finish_reason": "tool_calls" if tool_calls else "stop",
            }
        ],
        "usage": _usage(body),
    }


def _stream(completion: Dict[str, Any], include_usage: bool) -> Iterator[bytes]:
    base = {
        "id": completion["id"],
        "object": "chat.completion.chunk",
        "created": completion["created"],
        "model": completion["model"],
    }
    message = completion["choices"][0]["message"]
    frames: List[Dict[str, Any]] = [
        {**base, "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}]}
    ]
    if message.get("content"):
        frames.append(
            {
                **base,
                "choices": [
                    {
                        "index": 0,
                        "delta": {"content": message["content"]},
                        "finish_reason": None,
                    }
                ],
            }
        )
    for index, call in enumerate(message.get("tool_calls") or []):
        frames.append(
            {
                **base,
                "choices": [
                    {
                        "index": 0,
                        "delta": {
                            "tool_calls": [
                                {
                                    "index": index,
                                    "id": call["id"],
                                    "type": "function",
                                    "function": call["function"],
                                }
                            ]
                        },
                        "finish_reason": None,
                    }
                ],
            }
        )
    frames.append(
        {
            **base,
            "choices": [
                {
                    "index": 0,
                    "delta": {},
                    "finish_reason": completion["choices"][0]["finish_reason"],
                }
            ],
        }
    )
    if include_usage:
        frames.append({**base, "choices": [], "usage": completion["usage"]})
    for frame in frames:
        yield f"data: {json.dumps(frame, ensure_ascii=False, separators=(',', ':'))}\n\n".encode(
            "utf-8"
        )
    yield b"data: [DONE]\n\n"


def _response(content: bytes, content_type: str) -> requests.Response:
    response = requests.Response()
    response.status_code = 200
    response.headers["Content-Type"] = content_type
    response.encoding = "utf-8"
    response._content = content
    # This response was produced locally rather than read from urllib3. Mark
    # the byte buffer consumed so requests.iter_lines() slices it instead of
    # trying to read a nonexistent raw network stream.
    response._content_consumed = True
    response.url = "claude-code://local"
    return response


class _LiveBody:
    """A ``Response.raw`` stand-in that relays a generator as it produces bytes."""

    def __init__(self, chunks: Iterator[bytes], on_close: Any = None) -> None:
        self._chunks = chunks
        self._on_close = on_close

    def stream(self, _chunk_size: int = 0, decode_content: bool = True) -> Iterator[bytes]:
        yield from self._chunks

    def close(self) -> None:
        close = getattr(self._chunks, "close", None)
        if close is not None:
            close()
        if self._on_close is not None:
            self._on_close()


def _sse(frame: Dict[str, Any]) -> bytes:
    return f"data: {json.dumps(frame, ensure_ascii=False, separators=(',', ':'))}\n\n".encode("utf-8")


# How often the caller's connection is looked at while nothing is being sent.
_CLIENT_POLL_SECONDS = 0.5


def _caller_socket() -> Any:
    """The connection of the HTTP request being served, when there is one.

    Read in the request's own thread. Werkzeug's server puts the socket in the
    WSGI environment; a test client or another server has none, and then the
    caller is only known to be gone when a write to it fails.
    """
    try:
        from flask import has_request_context, request

        if has_request_context():
            return request.environ.get("werkzeug.socket")
    except Exception:  # noqa: BLE001 - no request, no socket
        pass
    return None


def _caller_gone(connection: Any) -> bool:
    """Whether the caller has closed (or reset) its side of ``connection``.

    The request has been read in full, so the socket only becomes readable
    again when the caller hangs up. A stopped turn does exactly that, and
    while the model is still thinking nothing is written to the caller, so no
    failed write would reveal it: the CLI kept generating, and billing, for up
    to 45 seconds after Stop (live 2026-11-30).
    """
    if connection is None:
        return False
    try:
        readable, _, _ = select.select([connection], [], [], 0)
        if not readable:
            return False
        return connection.recv(1, socket.MSG_PEEK) == b""
    except (OSError, ValueError):
        return True


def _rest_of_answer(streamed: str, content: str) -> str:
    """What still has to be sent of ``content`` after ``streamed`` went out live.

    The text sent live is the model's own answer text. The final content is
    normally that same text (nothing left to send) or continues it. When the
    two differ, the final content is the answer of record and follows on.
    """
    if streamed and content.startswith(streamed):
        return content[len(streamed):]
    sent, final = streamed.strip(), content.strip()
    if not final or not sent:
        return content if not sent else ""
    if final in sent or sent in final and not final.startswith(sent):
        # Already shown, or shown inside a version that only adds a lead-in.
        return ""
    if final.startswith(sent):
        return final[len(sent):]
    return "\n\n" + final


def _live_stream(
    events: "queue.Queue[Any]",
    first: List[Any],
    done: threading.Event,
    outcome: Dict[str, Any],
    cancel: threading.Event,
    public_model: str,
    include_usage: bool,
    connection: Any = None,
) -> Iterator[bytes]:
    """Relay a CLI call as it happens: answer text as it is written, then the rest.

    The answer used to arrive only when the whole call had finished, so a long
    reply showed as minutes of "waiting for model response". Text the model
    writes is now sent on as content the moment it appears.

    While nothing is being written (thinking, or a tool call being composed)
    a keepalive goes out instead. Each keepalive is a real chunk with no
    choices — the shape of a usage frame — rather than an SSE comment, because
    SDK clients drop comments before their stall detectors see them. Hermes
    resets both its HTTP read timeout and its stale-stream timer on every chunk.
    """
    base = {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": public_model,
    }

    def chunk(delta: Dict[str, Any], finish: Any = None) -> bytes:
        return _sse({**base, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]})

    streamed: List[str] = []
    pending = list(first)
    try:
        yield chunk({"role": "assistant"})
        last_sent = time.monotonic()
        while True:
            if pending:
                piece = pending.pop(0)
            else:
                try:
                    piece = events.get(timeout=min(_CLIENT_POLL_SECONDS, _KEEPALIVE_SECONDS))
                except queue.Empty:
                    if done.is_set():
                        break
                    if _caller_gone(connection):
                        return  # the ``finally`` below stops the CLI
                    if time.monotonic() - last_sent >= _KEEPALIVE_SECONDS:
                        last_sent = time.monotonic()
                        yield _sse({**base, "choices": []})
                    continue
            last_sent = time.monotonic()
            if piece is None:  # the call has finished
                break
            streamed.append(piece)
            yield chunk({"content": piece})
        # Anything still queued behind the end marker.
        while True:
            try:
                piece = events.get_nowait()
            except queue.Empty:
                break
            if piece:
                streamed.append(piece)
                yield chunk({"content": piece})

        error = outcome.get("error")
        completion = None
        if error is None:
            try:
                completion = _completion(outcome["body"], public_model)
            except Exception as exc:  # noqa: BLE001 - reported in-stream below
                error = ProviderError(f"Claude Code returned an unreadable answer: {exc}")
        if completion is None:
            # Headers are already sent, so a failure can only travel in-stream.
            # OpenAI clients raise an APIError carrying this message.
            yield _sse(
                {
                    "error": {
                        "message": str(error) or "Claude Code failed.",
                        "type": "provider_error",
                        "code": getattr(error, "status_code", None),
                    }
                }
            )
            return
        message = completion["choices"][0]["message"]
        rest = _rest_of_answer("".join(streamed), message.get("content") or "")
        if rest:
            yield chunk({"content": rest})
        for index, call in enumerate(message.get("tool_calls") or []):
            yield chunk(
                {"tool_calls": [{"index": index, "id": call["id"], "type": "function", "function": call["function"]}]}
            )
        yield chunk({}, completion["choices"][0]["finish_reason"])
        if include_usage:
            yield _sse({**base, "choices": [], "usage": completion["usage"]})
        yield b"data: [DONE]\n\n"
    finally:
        if not done.is_set():
            # The caller went away (interrupt, closed tab): stop the CLI too.
            cancel.set()


def _request_stream(payload: Dict[str, Any], upstream_model: str) -> requests.Response:
    stream_options = payload.get("stream_options")
    include_usage = bool(
        isinstance(stream_options, dict) and stream_options.get("include_usage")
    )
    cancel = threading.Event()
    done = threading.Event()
    outcome: Dict[str, Any] = {}
    events: "queue.Queue[Any]" = queue.Queue()

    def work() -> None:
        try:
            outcome["body"] = _run_cli(
                payload,
                upstream_model,
                ceiling=_stream_timeout_seconds(),
                cancel=cancel,
                on_text=events.put,
            )
        except BaseException as exc:  # noqa: BLE001 - handed to the caller
            outcome["error"] = exc
        finally:
            done.set()
            events.put(None)

    threading.Thread(target=work, daemon=True, name="claude-code-cli").start()
    # Wait for whichever comes first: the call ending, its first answer text,
    # or the commit time. A call that ends (or fails) before any text is
    # answered exactly as before, so quick refusals — rate limits, sign-in, a
    # bad proxy — still reach dispatch as real HTTP errors it can fall back on.
    first: List[Any] = []
    connection = _caller_socket()
    commit_at = time.monotonic() + _STREAM_COMMIT_SECONDS
    while True:
        remaining = commit_at - time.monotonic()
        if remaining <= 0:
            break
        try:
            piece = events.get(timeout=min(_CLIENT_POLL_SECONDS, remaining))
        except queue.Empty:
            if _caller_gone(connection):
                # Nobody is waiting for this answer any more: stop paying for it.
                cancel.set()
                raise ProviderError("The request was cancelled before Claude Code finished.")
            continue
        if piece is not None:
            first.append(piece)
        break
    if not first and done.is_set():
        error = outcome.get("error")
        if error is not None:
            raise error
        completion = _completion(outcome["body"], upstream_model)
        return _response(b"".join(_stream(completion, include_usage)), "text/event-stream")

    response = requests.Response()
    response.status_code = 200
    response.headers["Content-Type"] = "text/event-stream"
    response.encoding = "utf-8"
    response.raw = _LiveBody(
        _live_stream(events, first, done, outcome, cancel, upstream_model, include_usage, connection),
        on_close=lambda: None if done.is_set() else cancel.set(),
    )
    response.url = "claude-code://local"
    return response


def request_chat(
    _credentials: ResolvedCredentials,
    payload: Dict[str, Any],
    upstream_model: str,
    *,
    stream: bool,
    allow_preconnect_retry: bool = True,
) -> requests.Response:
    if stream:
        return _request_stream(payload, upstream_model)
    body = _run_cli(payload, upstream_model)
    completion = _completion(body, upstream_model)
    return _response(
        json.dumps(completion, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        "application/json",
    )


def call_model(
    call: ModelCall,
    credentials: ResolvedCredentials,
    upstream_model: str,
) -> str:
    messages: List[Dict[str, Any]] = []
    if isinstance(call.system, str) and call.system.strip():
        messages.append({"role": "system", "content": call.system})
    messages.extend(call.messages or [])
    payload: Dict[str, Any] = {"messages": messages}
    response = request_chat(credentials, payload, upstream_model, stream=False)
    body = response.json()
    try:
        content = body["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as exc:
        raise ProviderError("Claude Code returned an unexpected response.") from exc
    if not isinstance(content, str):
        raise ProviderError("Claude Code returned no text.")
    return content
