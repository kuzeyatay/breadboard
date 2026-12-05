"""Steer the real Hermes gateway at every moment of a turn.

Runs the real ``tui_gateway`` request handlers and the real ``AIAgent`` loop in
this process, against a scripted fake model server (no account, no quota). For
each trial it starts a turn and sends a steer at a chosen offset exactly the way
Breadboard's adapter does (``session.redirect`` with ``expected_turn_id`` and
``queue_if_unavailable: false``), then asks again every 200 ms while the turn
is alive -- the "hold" this change adds. It records what Hermes answered on the
first ask, how long the hold lasted, and whether the model really received the
correction.

Usage (from the dashboard folder, with Hermes's own Python):

    ../hermes-agent/.venv/Scripts/python.exe scripts/instant-steering-hermes-sweep.py ../hermes-agent [quick|presubmit]

``quick`` uses a coarse sweep; ``presubmit`` runs only the double-text cases
(the steer is pressed before the first message has reached Hermes). The
companion ``instant-steering-runtime-smoke.mjs`` drives Breadboard's real
adapter over the WebSocket; this one adds tool calls, so it also covers the
gaps between a tool batch and the next model request.
"""

from __future__ import annotations

import http.server
import json
import os
import sys
import tempfile
import threading
import time

HERMES_DIR = os.path.abspath(sys.argv[1])
QUICK = len(sys.argv) > 2 and sys.argv[2] == "quick"

home = tempfile.mkdtemp(prefix="hermes-steer-harness-")
workdir = tempfile.mkdtemp(prefix="hermes-steer-work-")
os.environ["HERMES_HOME"] = home
os.environ["TERMINAL_CWD"] = workdir
for name in list(os.environ):
    if name.endswith("_API_KEY") or name.endswith("_BASE_URL"):
        os.environ.pop(name, None)

# ── Fake model ────────────────────────────────────────────────────────────
requests_seen: list[dict] = []
requests_lock = threading.Lock()
TOOL_SLEEP = 1.0
TEXT_SECONDS = 0.7


def _plan_step(messages: list[dict]) -> str:
    """tool, tool, then the final answer -- counted within the current turn."""
    last_user = max((i for i, m in enumerate(messages) if m.get("role") == "user"), default=-1)
    # A steer arrives as a new user message, so count tool results in the whole
    # turn: everything after the turn's original prompt (marked TURN-).
    start = max((i for i, m in enumerate(messages)
                 if m.get("role") == "user" and "TURN-" in str(m.get("content"))), default=last_user)
    tools_done = sum(1 for m in messages[start:] if m.get("role") == "tool")
    return "tool" if tools_done < 2 else "final"


class Model(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # noqa: D401 - quiet
        pass

    def do_GET(self):
        body = json.dumps({"object": "list", "data": [{"id": "fake-model", "object": "model"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length) or b"{}")
        messages = payload.get("messages") or []
        step = _plan_step(messages)
        with requests_lock:
            requests_seen.append({"at": time.time(), "messages": messages, "step": step})
        if not payload.get("stream"):
            body = json.dumps({
                "id": "cmpl", "object": "chat.completion", "model": "fake-model",
                "choices": [{"index": 0, "finish_reason": "stop",
                             "message": {"role": "assistant", "content": "Summary."}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        def chunk(delta: dict, finish: str | None = None, usage: dict | None = None):
            frame = {"id": "cmpl", "object": "chat.completion.chunk", "model": "fake-model",
                     "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            if usage:
                frame["usage"] = usage
            self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode())
            self.wfile.flush()

        try:
            chunk({"role": "assistant", "content": ""})
            words = ("Looking into it now. " if step == "tool" else "Here is the final answer. ").split(" ")
            pieces = max(4, int(TEXT_SECONDS / 0.05))
            for index in range(pieces):
                chunk({"content": words[index % len(words)] + " "})
                time.sleep(0.05)
            if step == "tool":
                call_id = f"call_{int(time.time() * 1000)}"
                arguments = json.dumps({"command": f'python -c "import time; time.sleep({TOOL_SLEEP})"'})
                chunk({"tool_calls": [{"index": 0, "id": call_id, "type": "function",
                                       "function": {"name": "terminal", "arguments": arguments}}]})
                chunk({}, "tool_calls", {"prompt_tokens": 20, "completion_tokens": 8, "total_tokens": 28})
            else:
                chunk({}, "stop", {"prompt_tokens": 20, "completion_tokens": 8, "total_tokens": 28})
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionError, OSError):
            pass  # the agent cancelled this request: that is a redirect landing


model_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
model_server.daemon_threads = True
threading.Thread(target=model_server.serve_forever, daemon=True).start()
BASE_URL = f"http://127.0.0.1:{model_server.server_address[1]}/v1"

with open(os.path.join(home, "config.yaml"), "w", encoding="utf-8") as handle:
    handle.write(
        "model:\n"
        "  default: fake-model\n"
        "  provider: custom\n"
        f"  base_url: {BASE_URL}\n"
        "  api_key: harness\n"
        "  context_length: 200000\n"
        "approvals:\n  mode: off\n"
        "memory:\n  memory_enabled: false\n  user_profile_enabled: false\n"
        "compression:\n  enabled: false\n"
    )

sys.path.insert(0, HERMES_DIR)
os.chdir(HERMES_DIR)
from tui_gateway import server  # noqa: E402

events: list[dict] = []
events_lock = threading.Lock()


def _capture(obj: dict) -> bool:
    with events_lock:
        events.append({"at": time.time(), **obj})
    return True


server.write_json = _capture


def rpc(method: str, params: dict) -> dict:
    response = server._methods[method](f"harness-{time.time()}", params)
    if response is None:
        return {}
    if response.get("error"):
        return {"error": response["error"]}
    return response.get("result") or {}


def events_of(sid: str, kind: str, since: float) -> list[dict]:
    with events_lock:
        return [e for e in events
                if e.get("method") == "event" and e["params"].get("session_id") == sid
                and e["params"].get("type") == kind and e["at"] >= since]


def wait_idle(sid: str, timeout: float = 120.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not server._sessions.get(sid, {}).get("running"):
            return True
        time.sleep(0.05)
    return False


created = rpc("session.create", {"model": "fake-model", "provider": "custom", "cwd": workdir,
                                 "enabled_toolsets": ["terminal"], "title": "steer harness"})
if "error" in created:
    print("session.create failed:", created)
    sys.exit(2)
SID = created["session_id"]
print(f"session {SID} · model at {BASE_URL} · HERMES_HOME {home}")


def steer_held(turn_id: str, text: str, run_alive) -> dict:
    """Breadboard's adapter loop: ask, and while the run lives (`isCurrent`), ask again."""
    first = None
    attempts = 0
    began = time.time()
    while True:
        if not run_alive():
            return {"first": first or "run_not_active", "attempts": attempts, "outcome": "run_ended", "held": time.time() - began}
        result = rpc("session.redirect", {"session_id": SID, "text": text,
                                         "queue_if_unavailable": False, "expected_turn_id": turn_id})
        attempts += 1
        status = result.get("status") or f"error:{(result.get('error') or {}).get('code')}"
        first = first or status
        if status == "redirected":
            return {"first": first, "attempts": attempts, "outcome": "redirected", "held": time.time() - began}
        if status != "rejected":
            return {"first": first, "attempts": attempts, "outcome": status, "held": time.time() - began}
        if time.time() - began > 90:
            return {"first": first, "attempts": attempts, "outcome": "timeout", "held": time.time() - began}
        time.sleep(0.2)


def run_trial(index: int, offset: float, pre_submit: bool = False) -> dict:
    turn_id = f"turn-{index}-{int(time.time() * 1000)}"
    marker = f"STEER-{index}"
    with requests_lock:
        first_request = len(requests_seen)
    started = time.time()
    outcome: dict = {}
    submitted_evt = threading.Event()

    def run_alive() -> bool:
        # Breadboard's run row is active from the moment the message is sent,
        # before Hermes has the prompt, until the turn it started has ended.
        if not submitted_evt.is_set():
            return True
        session = server._sessions.get(SID, {})
        return bool(session.get("running")) and session.get("active_client_turn_id") == turn_id

    def steer():
        if not pre_submit:
            time.sleep(offset)
        outcome.update(steer_held(turn_id, f"{marker}: change of plan", run_alive))
        outcome["sent_at"] = time.time() - started

    thread = threading.Thread(target=steer, daemon=True)
    if pre_submit:
        # Double texting the first message: the steer is pressed while
        # Breadboard is still preparing the prompt it has not submitted yet.
        thread.start()
        time.sleep(offset)
    submitted = rpc("prompt.submit", {"session_id": SID, "text": f"TURN-{index}: do the work",
                                     "client_turn_id": turn_id})
    submitted_evt.set()
    if "error" in submitted:
        return {"index": index, "offset": offset, "error": submitted["error"]}
    if not pre_submit:
        thread.start()
    thread.join(timeout=150)
    idle = wait_idle(SID)
    duration = time.time() - started
    with requests_lock:
        turn_requests = requests_seen[first_request:]
    delivered = any(marker in json.dumps(request["messages"]) for request in turn_requests)
    completes = events_of(SID, "message.complete", started)
    errors = events_of(SID, "error", started)
    return {
        "index": index, "offset": round(offset, 2), "pre_submit": pre_submit,
        "first": outcome.get("first"), "attempts": outcome.get("attempts"),
        "outcome": outcome.get("outcome"), "held_ms": round(outcome.get("held", 0) * 1000),
        "model_saw_steer": delivered, "turn_finished": idle, "turn_seconds": round(duration, 2),
        "completes": len(completes), "errors": [e["params"].get("payload") for e in errors],
        "model_requests": len(turn_requests),
    }


# Warm-up: builds the agent, proves a plain turn works, measures its length.
t0 = time.time()
plain = rpc("prompt.submit", {"session_id": SID, "text": "TURN-warm: do the work", "client_turn_id": "turn-warm"})
if "error" in plain:
    print("warm-up prompt failed:", plain)
    sys.exit(2)
if not wait_idle(SID, 180):
    print("warm-up turn never finished")
    sys.exit(2)
with requests_lock:
    warm_steps = [r["step"] for r in requests_seen]
# The first turn also builds the agent; time a second one for the real length.
t1 = time.time()
rpc("prompt.submit", {"session_id": SID, "text": "TURN-warm2: do the work", "client_turn_id": "turn-warm2"})
wait_idle(SID, 180)
turn_length = time.time() - t1
print(f"plain turn: {turn_length:.1f}s, model steps {warm_steps}, "
      f"errors {[e['params'].get('payload') for e in events_of(SID, 'error', t0)]}")
if warm_steps.count("tool") < 2 or "final" not in warm_steps:
    print("the scripted turn did not run its tool calls; aborting")
    sys.exit(2)

step = 0.45 if QUICK else 0.11
PRE_ONLY = len(sys.argv) > 2 and sys.argv[2] == "presubmit"
offsets = []
value = 0.0
while value < turn_length + 0.3:
    offsets.append(value)
    value += step
results = []
for index, offset in enumerate([] if PRE_ONLY else offsets, start=1):
    results.append(run_trial(index, offset))
    print(json.dumps(results[-1]))
base = len(results)
for extra, delay in enumerate([0.1, 0.3, 0.6, 1.0, 1.7, 2.5, 4.0] if not QUICK else [0.5], start=1):
    results.append(run_trial(base + extra, delay, pre_submit=True))
    print(json.dumps(results[-1]))

steered = [r for r in results if r.get("outcome") == "redirected"]
fallback = [r for r in results if r.get("outcome") == "run_ended"]
bad = [r for r in results if r.get("outcome") not in ("redirected", "run_ended") or r.get("error")]
lost = [r for r in steered if not r["model_saw_steer"]]
first_rejected = [r for r in results if r.get("first") == "rejected"]
rescued = [r for r in first_rejected if r.get("outcome") == "redirected"]
unfinished = [r for r in results if not r.get("turn_finished")]
print("\n== summary ==")
print(f"trials: {len(results)}")
print(f"taken on the first ask:            {sum(1 for r in results if r.get('first') == 'redirected')}")
print(f"refused on the first ask:          {len(first_rejected)}  (each of these was the old 'cannot steer' case)")
print(f"  ...then applied by the hold:     {len(rescued)}  (longest hold {max([r['held_ms'] for r in rescued] or [0])} ms)")
print(f"  ...turn ended first (follow-up): {len(fallback)}")
print(f"steers the model never received:   {len(lost)}")
print(f"unexpected outcomes:               {len(bad)}")
print(f"turns that did not finish:         {len(unfinished)}")
ok = not lost and not bad and not unfinished
print("RESULT:", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
