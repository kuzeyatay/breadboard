"""Live QA for the Claude Code route: does a Claude turn behave, and what does it cost?

Runs real requests through ChatMock's Claude Code provider (the same function
Hermes reaches over HTTP) with the real Breadboard system prompt and tool list,
and checks the things that have gone wrong before:

  plain     a short answer is one model request
  tool      a step that needs a function returns that call from one request
  loop      a three-step tool loop reads its history back from the cache
  essay     a long written answer arrives whole and is not generated twice
  stop      cancelling a running call stops the CLI within seconds

    node scripts/request-size/measure-request-size.mjs --dump-payload payload.json
    python scripts/request-size/claude_route_qa.py --payload payload.json \
        [--model claude-opus-5-5] [--effort high] [--only plain,tool,...] [--json]

Spends real quota: roughly one full-size request written to the cache, a few
cached reads, and about 4k output tokens for the essay. Exit code 1 when a
check fails.
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "services" / "chatmock"))

from chatmock.providers import claude_code as cc  # noqa: E402

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("--payload", required=True, help="file written by measure-request-size.mjs --dump-payload")
parser.add_argument("--model", default="claude-opus-5-5")
parser.add_argument("--effort", default="high")
parser.add_argument("--only", default="plain,tool,loop,essay,stop")
parser.add_argument("--json", action="store_true")
args = parser.parse_args()

payload = json.loads(Path(args.payload).read_text(encoding="utf-8"))
SYSTEM, TOOLS = payload["system"], payload["tools"]
RUN = f"qa-{int(time.time())}"

# Every launch is observed, so a check can say how many model requests one
# call made and whether it was stopped early.
observed: dict = {}
_real_launch = cc._launch


def _launch(*a, **k):
    completed = _real_launch(*a, **k)
    observed["requests"] = len(completed.requests)
    observed["drafted"] = bool(getattr(completed, "drafted", None))
    observed["native"] = '"type":"result"' not in completed.stdout.replace(" ", "") and not observed["drafted"]
    return completed


cc._launch = _launch


def call(messages, *, tools=True, cancel=None):
    started = time.monotonic()
    body = cc._run_cli(
        {
            "messages": [{"role": "system", "content": SYSTEM}, *messages],
            **({"tools": TOOLS, "tool_choice": "auto"} if tools else {}),
            "reasoning_effort": args.effort,
        },
        args.model,
        ceiling=900,
        cancel=cancel,
    )
    completion = cc._completion(body, args.model)
    return {
        "seconds": round(time.monotonic() - started, 1),
        "message": completion["choices"][0]["message"],
        "usage": completion["usage"],
        "requests": observed.get("requests"),
        "stoppedOnRepeat": observed.get("drafted"),
        "stoppedOnNativeCall": observed.get("native"),
    }


def summary(result):
    usage = result["usage"]
    cached = usage["prompt_tokens_details"]["cached_tokens"]
    return {
        "seconds": result["seconds"],
        "modelRequests": result["requests"],
        "promptTokens": usage["prompt_tokens"],
        "cachedShare": round(cached / usage["prompt_tokens"], 2) if usage["prompt_tokens"] else 0,
        "outputTokens": usage["completion_tokens"],
        "billedPromptTokens": (usage.get("billed") or {}).get("prompt_tokens", usage["prompt_tokens"]),
    }


def check_plain():
    result = call([{"role": "user", "content": f"({RUN}) In one sentence: what is a capacitor?"}])
    content = result["message"].get("content") or ""
    ok = result["requests"] == 1 and 10 < len(content) < 1200 and not result["message"].get("tool_calls")
    return ok, {**summary(result), "answerChars": len(content)}


TASK = (
    f"({RUN}) In my Next.js site at C:/sites/shop, apply a new palette: sea blue #1B6CA8 as primary, "
    "sand #E9DCC3 as background, ink #1D2733 for text. Update app/globals.css and docs/style-notes.md."
)


def check_tool():
    result = call([{"role": "user", "content": TASK}])
    calls = result["message"].get("tool_calls") or []
    ok = result["requests"] == 1 and len(calls) >= 1
    return ok, {**summary(result), "calls": [c["function"]["name"] for c in calls]}


def check_loop():
    css = "\n".join(f".card-{i} {{ color: var(--old-{i % 7}); border: 1px solid var(--old-line); }}" for i in range(40))
    tool_results = [
        json.dumps({"exitCode": 0, "stdout": "== app/globals.css ==\n" + css + "\n== docs/style-notes.md ==\n# Style notes\nPrimary: old blue."}),
        json.dumps({"exitCode": 0, "stdout": "app/globals.css written; 0 --old- tokens remain"}),
        json.dumps({"exitCode": 0, "stdout": "docs/style-notes.md written"}),
    ]
    messages = [{"role": "user", "content": TASK + " (loop)"}]
    steps = []
    for step in range(3):
        result = call(messages)
        steps.append(summary(result))
        message = result["message"]
        if not message.get("tool_calls"):
            break
        messages.append(message)
        for tool_call in message["tool_calls"]:
            messages.append({"role": "tool", "tool_call_id": tool_call["id"], "content": tool_results[step]})
    later = steps[1:]
    ok = (
        len(steps) >= 2
        and all(s["modelRequests"] == 1 for s in steps)
        and all(s["cachedShare"] >= 0.8 for s in later)
        # The size Hermes is told must be the chat's, not a multiple of it.
        and all(s["promptTokens"] < steps[0]["promptTokens"] * 1.5 for s in later)
    )
    return ok, {"steps": steps}


def check_essay():
    ask = (
        f"({RUN}) Write a 1200-word essay with headings, a few bullet lists and formulas explaining the "
        "perceptron, Cover's theorem and the curse of dimensionality for a first-year student. "
        "Give me the full essay here in the chat, not as a file."
    )
    result = call([{"role": "user", "content": ask}])
    content = result["message"].get("content") or ""
    words = len(content.split())
    # Generated once: output tokens stay near the essay's own size plus
    # thinking (measured 1.5 to 2.8 tokens a word); written twice it was 5.4.
    ok = (
        words >= 800 and "#" in content and result["requests"] == 1
        and result["usage"]["completion_tokens"] < words * 4
    )
    return ok, {**summary(result), "words": words, "stoppedOnRepeat": result["stoppedOnRepeat"],
                "outputTokensPerWord": round(result["usage"]["completion_tokens"] / max(words, 1), 2)}


def check_stop():
    cancel = threading.Event()
    outcome: dict = {}

    def work():
        try:
            call([{"role": "user", "content": f"({RUN}) Write a 3000-word history of the transistor."}], tools=False, cancel=cancel)
            outcome["finished"] = True
        except cc.ProviderError as error:
            outcome["error"] = str(error)

    worker = threading.Thread(target=work, daemon=True)
    worker.start()
    time.sleep(8)
    pressed = time.monotonic()
    cancel.set()
    worker.join(timeout=30)
    took = round(time.monotonic() - pressed, 1)
    ok = not worker.is_alive() and "cancelled" in outcome.get("error", "") and took <= 10
    return ok, {"secondsToStop": took, "outcome": outcome.get("error") or ("finished" if outcome.get("finished") else "still running")}


CHECKS = {"plain": check_plain, "tool": check_tool, "loop": check_loop, "essay": check_essay, "stop": check_stop}
report = {"model": args.model, "effort": args.effort, "checks": {}}
failed = False
for name in [n.strip() for n in args.only.split(",") if n.strip()]:
    try:
        ok, detail = CHECKS[name]()
    except Exception as error:  # noqa: BLE001 - a crash is a failed check
        ok, detail = False, {"error": f"{type(error).__name__}: {error}"[:400]}
    failed = failed or not ok
    report["checks"][name] = {"pass": ok, **detail}
    if not args.json:
        print(f"{'PASS' if ok else 'FAIL'}  {name:6s} {json.dumps(detail, ensure_ascii=False)}", flush=True)
if args.json:
    print(json.dumps(report, indent=2, ensure_ascii=False))
sys.exit(1 if failed else 0)
