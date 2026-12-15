"""Live A/B: what does the turn after a tool-using turn cost on the Claude Code route?

Plays the same two-turn chat twice through ChatMock's Claude Code provider with
the real Breadboard system prompt and tool list: once with conversation
sessions (the CLI that answered turn 1 is handed turn 2) and once without (a
fresh CLI reads the whole chat again). Function results are canned. Reports,
for the first model request of turn 2, how many prompt tokens were written to
the cache, read from it, and sent uncached.

    node scripts/request-size/measure-request-size.mjs --dump-payload payload.json
    python scripts/request-size/claude_conversation_qa.py --payload payload.json \
        [--model claude-sonnet-5-5] [--effort low] [--json]

Spends real quota: two chats of a few model requests each.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "services" / "chatmock"))

from chatmock.providers import claude_code as cc  # noqa: E402

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("--payload", required=True, help="file written by measure-request-size.mjs --dump-payload")
parser.add_argument("--model", default="claude-sonnet-5-5")
parser.add_argument("--effort", default="low")
parser.add_argument("--max-steps", type=int, default=6)
parser.add_argument("--json", action="store_true")
args = parser.parse_args()

payload = json.loads(Path(args.payload).read_text(encoding="utf-8"))
SYSTEM, TOOLS = payload["system"], payload["tools"]

CANNED = {
    "calendar_agenda": {"events": [
        {"title": "Power systems lecture", "start": "10:45", "end": "12:30", "location": "Flux 1.02"},
        {"title": "Lab: pneumatics budget review", "start": "13:30", "end": "15:00", "location": "Gemini-Zuid"},
        {"title": "Dinner with Ece", "start": "19:00", "location": "Stratumseind"},
    ]},
    "weather_forecast": {"location": "Eindhoven", "today": {"high_c": 6, "low_c": 1, "summary": "Light rain until 14:00"},
                         "tomorrow": {"high_c": 4, "low_c": -1, "summary": "Clear, frost overnight"}},
}


def result_for(name: str) -> str:
    return json.dumps(CANNED.get(name, {"ok": True, "summary": f"{name}: nothing to report"}))


def step(messages):
    started = time.monotonic()
    body = cc._run_cli(
        {"messages": messages, "tools": TOOLS, "reasoning_effort": args.effort}, args.model, ceiling=300,
    )
    completion = cc._completion(body, args.model)
    usage = (body.get("request_usage") or [{}])[0]
    return completion["choices"][0]["message"], {
        "seconds": round(time.monotonic() - started, 1),
        "cache_write": int(usage.get("cache_creation_input_tokens") or 0),
        "cache_read": int(usage.get("cache_read_input_tokens") or 0),
        "uncached": int(usage.get("input_tokens") or 0),
        "output": int(usage.get("output_tokens") or 0),
    }


def turn(messages):
    """Run one user turn to its answer; returns the messages and the first request's usage."""
    first = None
    for _ in range(args.max_steps):
        message, usage = step(messages)
        first = first or usage
        messages = [*messages, message]
        calls = message.get("tool_calls") or []
        if not calls:
            return messages, first
        messages += [
            {"role": "tool", "tool_call_id": call["id"], "content": result_for(call["function"]["name"])}
            for call in calls
        ]
    raise SystemExit("turn did not finish within --max-steps")


def chat(conversation_sessions: bool):
    os.environ["CHATMOCK_CLAUDE_CODE_CONVERSATION_SESSIONS"] = "1" if conversation_sessions else "0"
    launches = []
    real = cc._launch

    def counting(*a, **k):
        launches.append(1)
        return real(*a, **k)

    cc._launch = counting
    try:
        # The nonce keeps the two runs from sharing turn 1 in the cache; the
        # system prompt and tools before it are shared by both, as in real use.
        nonce = f"(ref {time.time_ns()})"
        messages = [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": f"What's on my calendar today, and will I need an umbrella? {nonce}"},
        ]
        messages, turn1 = turn(messages)
        messages = [*messages, {"role": "user", "content": "Thanks. Which of those is the longest, in minutes?"}]
        messages, turn2 = turn(messages)
        return {"turn1_first": turn1, "turn2_first": turn2, "cli_launches": len(launches),
                "answer": messages[-1].get("content")}
    finally:
        cc._launch = real
        with cc._live_lock:
            sessions = list(cc._live_sessions.values())
            cc._live_sessions.clear()
        for session in sessions:
            session.close()


report = {"model": args.model, "effort": args.effort, "fresh": chat(False), "conversation": chat(True)}
if args.json:
    print(json.dumps(report, indent=2))
else:
    for mode in ("fresh", "conversation"):
        r = report[mode]
        t2 = r["turn2_first"]
        print(f"{mode:13s} launches={r['cli_launches']}  turn 2 first request: write={t2['cache_write']:>6}  "
              f"read={t2['cache_read']:>6}  uncached={t2['uncached']:>5}  out={t2['output']:>5}  {t2['seconds']}s")
        print(f"{'':13s} answer: {str(r['answer'])[:160]!r}")
