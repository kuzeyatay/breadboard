"""Live QA of the Claude route over HTTP, read the way Hermes reads it.

Streams real requests from a running ChatMock with the OpenAI Python client
(the client Hermes uses), with the real Breadboard system prompt and tools:

  essay   a long answer starts appearing early, arrives whole, is billed once
  tool    a step that needs a function comes back as a streamed tool call
  stop    closing the stream mid-answer stops the Claude CLI
  image   an attached picture is actually seen (three coloured stripes, named in order)

Run it with the hermes-agent Python (it has the openai package):

    node scripts/request-size/measure-request-size.mjs --dump-payload payload.json
    <hermes-agent>/.venv/Scripts/python scripts/request-size/claude_route_http_qa.py \
        --payload payload.json --base-url http://127.0.0.1:<port>/v1 \
        [--model cliproxy/claude-opus-5-5] [--effort high] [--only essay,tool,stop,image]

Spends real quota (about one full-size request and 4k output tokens). Exit
code 1 when a check fails.
"""
from __future__ import annotations

import argparse
import base64
import json
import struct
import subprocess
import sys
import time
import zlib
from pathlib import Path

from openai import OpenAI

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("--payload", required=True)
parser.add_argument("--base-url", required=True)
parser.add_argument("--model", default="cliproxy/claude-opus-5-5")
parser.add_argument("--effort", default="high")
parser.add_argument("--only", default="essay,tool,stop,image")
args = parser.parse_args()

payload = json.loads(Path(args.payload).read_text(encoding="utf-8"))
client = OpenAI(base_url=args.base_url, api_key="local", timeout=900, max_retries=0)
RUN = f"http-qa-{int(time.time())}"


def stream(user, *, tools: bool = True, stop_after: float | None = None):
    started = time.monotonic()
    response = client.chat.completions.create(
        model=args.model,
        messages=[{"role": "system", "content": payload["system"]}, {"role": "user", "content": user}],
        stream=True,
        stream_options={"include_usage": True},
        extra_body={"reasoning_effort": args.effort},
        **({"tools": payload["tools"], "tool_choice": "auto"} if tools else {}),
    )
    first_text = None
    content, calls, usage, finish, chunks = [], {}, None, None, 0
    for chunk in response:
        chunks += 1
        if chunk.usage is not None:
            usage = chunk.usage.model_dump()
        for choice in chunk.choices:
            if choice.delta.content:
                if first_text is None:
                    first_text = time.monotonic() - started
                content.append(choice.delta.content)
            for call in choice.delta.tool_calls or []:
                calls[call.index] = call.function.name
            finish = choice.finish_reason or finish
        if stop_after is not None and first_text is not None and time.monotonic() - started > first_text + stop_after:
            response.close()
            break
    return {
        "seconds": round(time.monotonic() - started, 1),
        "firstTextSeconds": None if first_text is None else round(first_text, 1),
        "content": "".join(content),
        "calls": [calls[i] for i in sorted(calls)],
        "usage": usage or {},
        "finish": finish,
        "chunks": chunks,
    }


def claude_processes() -> int:
    """How many Claude CLI processes are running under ChatMock's temp folders."""
    script = (
        "(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^claude' -and "
        "$_.CommandLine -match 'breadboard-claude-' } | Measure-Object).Count"
    )
    out = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True)
    try:
        return int(out.stdout.strip() or 0)
    except ValueError:
        return -1


def check_essay():
    result = stream(
        f"({RUN}) Write a 1200-word essay with headings, a few bullet lists and formulas explaining the "
        "perceptron, Cover's theorem and the curse of dimensionality for a first-year student. "
        "Give me the full essay here in the chat, not as a file."
    )
    words = len(result["content"].split())
    usage = result["usage"]
    billed = (usage.get("billed") or {}).get("prompt_tokens", usage.get("prompt_tokens", 0))
    detail = {
        "seconds": result["seconds"], "firstTextSeconds": result["firstTextSeconds"], "words": words,
        "promptTokens": usage.get("prompt_tokens"), "billedPromptTokens": billed,
        "outputTokens": usage.get("completion_tokens"), "finish": result["finish"],
    }
    ok = (
        words >= 800
        and result["finish"] == "stop"
        and result["firstTextSeconds"] is not None
        # Text shows up while the answer is being written, not when it is done.
        and result["firstTextSeconds"] < result["seconds"] * 0.6
        # One model request: what is billed is the chat, not twice the chat.
        and billed == usage.get("prompt_tokens")
        and result["content"].count("# ") >= 2
        and result["content"].strip().count(result["content"].strip()[:80]) == 1
    )
    return ok, detail


def check_tool():
    result = stream(
        f"({RUN}) In my Next.js site at C:/sites/shop, apply a new palette: sea blue #1B6CA8 as primary, "
        "sand #E9DCC3 as background. Update app/globals.css."
    )
    ok = bool(result["calls"]) and result["finish"] == "tool_calls"
    return ok, {"seconds": result["seconds"], "calls": result["calls"], "leadIn": result["content"][:80],
                "promptTokens": result["usage"].get("prompt_tokens")}


def check_stop():
    before = claude_processes()
    # The check only means something if the stream was cut while the answer
    # was still being written. A reply that arrives whole in one burst (the
    # model wrote it straight into the structured answer) finishes on its own,
    # so ask again, up to three times, until one is caught mid-answer.
    for attempt in range(3):
        result = stream(
            f"({RUN}-{attempt}) Write a 3000-word history of the transistor, as plain prose.", stop_after=3
        )
        if result["finish"] is None:
            break
    else:
        return False, {"error": "no answer was still being written when the stream was closed"}
    stopped_at = time.monotonic()
    remaining = None
    while time.monotonic() - stopped_at < 30:
        remaining = claude_processes()
        if remaining <= before:
            break
        time.sleep(1)
    took = round(time.monotonic() - stopped_at, 1)
    ok = remaining is not None and remaining <= before and took <= 25
    return ok, {"streamedBeforeStop": len(result["content"]), "secondsUntilCliGone": took,
                "cliProcessesBefore": before, "cliProcessesAfter": remaining}


def _png(width: int, height: int, colour_at) -> bytes:
    rows = b"".join(bytes([0]) + b"".join(bytes(colour_at(x, y)) for x in range(width)) for y in range(height))

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return (
        bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])  # the PNG signature
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rows, 9))
        + chunk(b"IEND", b"")
    )


def check_image():
    # An order nobody would guess, so a right answer means the picture was seen.
    stripes = [(0, 160, 60), (220, 0, 200), (250, 220, 0)]
    picture = _png(300, 180, lambda x, y: stripes[min(2, x // 100)])
    result = stream([
        {"type": "text", "text": f"({RUN}) The attached picture has three vertical stripes. "
                                 "Name their colours from left to right, in one short sentence."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(picture).decode("ascii")}},
    ])
    low = result["content"].lower()
    middle = max(low.find(word) for word in ("magenta", "pink", "purple", "fuchsia"))
    positions = [low.find("green"), middle, low.find("yellow")]
    ok = result["finish"] == "stop" and not result["calls"] and min(positions) >= 0 and positions == sorted(positions)
    return ok, {"seconds": result["seconds"], "answer": result["content"][:160]}


CHECKS = {"essay": check_essay, "tool": check_tool, "stop": check_stop, "image": check_image}
failed = False
for name in [n.strip() for n in args.only.split(",") if n.strip()]:
    try:
        ok, detail = CHECKS[name]()
    except Exception as error:  # noqa: BLE001 - a crash is a failed check
        ok, detail = False, {"error": f"{type(error).__name__}: {error}"[:400]}
    failed = failed or not ok
    print(f"{'PASS' if ok else 'FAIL'}  {name:6s} {json.dumps(detail, ensure_ascii=False)}", flush=True)
sys.exit(1 if failed else 0)
