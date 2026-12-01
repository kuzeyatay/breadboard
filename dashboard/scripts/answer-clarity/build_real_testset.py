"""Build a test set of real Breadboard turns exactly as Breadboard sent them.

build_testset.py read only Hermes's message log, so its turns lacked the real
system prompt and per-turn context (replays used one generic 52k-character
prompt where real turns carry about 110k), it dropped every turn with a large
source in context and every chat whose session started on a non-GPT model, and
it had no access to the answer the user was shown (a Garden answer that went
through the rewrite pass differs from the model's draft). Replayed "today"
answers therefore did not resemble what the app gives.

This builder starts from the dashboard's own run records instead:

  hermes_runs.dispatch_json   the full system prompt and turn context of the run
  conversation_messages       the answer the user was shown, and whether it was rewritten
  Hermes state.db messages    the history and tool results, with the bytes sent
                              (api_content) where they differ from what is stored

Both databases are opened READ-ONLY. Output goes to the git-ignored .data/
folder; it holds the user's own conversations and must never be committed or
sent anywhere except the local model gateway.

  python build_real_testset.py [--since 2026-11-01] [--model gpt-6.2-sol]
        [--match regex] [--exclude regex] [--surface garden_chat] [--limit N] [--out real.json]
"""
import argparse
import json
import os
import re
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("APPDATA", "")) / "breadboard-desktop" / "Data"
MARKER = "<!-- breadboard:turn-context -->"
GARDEN_PAGES = "\n\nPages in the user's own Gardens that may be the same idea"
INLINE_PREFIX = "The user highlighted a specific excerpt"


def user_question(content: str) -> str:
    text = content or ""
    if "User question:" in text:
        text = text.split("User question:", 1)[1]
    return text.split(GARDEN_PAGES, 1)[0].strip()


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--since", default="2026-11-01")
    parser.add_argument("--model", default="gpt-6.2-sol", help="keep turns answered by this model ('' = any)")
    parser.add_argument("--surface", default="")
    parser.add_argument("--match", default="")
    parser.add_argument("--exclude", default="")
    parser.add_argument("--limit", type=int, default=0, help="keep the newest N")
    parser.add_argument("--max-chars", type=int, default=900_000)
    parser.add_argument("--out", default="real.json")
    args = parser.parse_args()

    brain = sqlite3.connect(f"file:{DATA / 'database' / 'brain.db'}?mode=ro", uri=True)
    hermes = sqlite3.connect(f"file:{DATA / 'runtime' / 'hermes' / 'state.db'}?mode=ro", uri=True)

    runs = brain.execute(
        "select r.id, r.started_at, r.dispatch_json, s.hermes_session_id, s.surface from hermes_runs r "
        "join hermes_runtime_sessions s on s.id = r.runtime_session_id "
        "where r.started_at >= ? and r.status in ('completed','complete','succeeded','done','finished') order by r.started_at desc",
        (args.since,),
    ).fetchall()
    if not runs:  # status names differ between versions; fall back to every run
        runs = brain.execute(
            "select r.id, r.started_at, r.dispatch_json, s.hermes_session_id, s.surface from hermes_runs r "
            "join hermes_runtime_sessions s on s.id = r.runtime_session_id where r.started_at >= ? order by r.started_at desc",
            (args.since,),
        ).fetchall()

    turns, skipped = [], {}

    def skip(reason: str) -> None:
        skipped[reason] = skipped.get(reason, 0) + 1

    for run_id, started, dispatch_json, session_id, surface in runs:
        try:
            dispatch = json.loads(dispatch_json)
        except Exception:
            skip("unreadable run record"); continue
        system = dispatch.get("system")
        asked = dispatch.get("runtimeText")
        client_id = dispatch.get("clientMessageId")
        model = (dispatch.get("model") or {}).get("modelID") or ""
        if not isinstance(system, str) or not isinstance(asked, str) or not client_id:
            skip("no stored prompt"); continue
        if args.model and model != args.model:
            skip("other model"); continue
        if args.surface and surface != args.surface:
            skip("other surface"); continue
        question = user_question(asked)
        if not question or len(question) > 1200 or question.lower() in {"continue", "go on"}:
            skip("no usable question"); continue
        if args.match and not re.search(args.match, question, re.I):
            continue
        if args.exclude and re.search(args.exclude, question, re.I):
            continue

        shown = brain.execute(
            "select content, metadata, surface from conversation_messages where client_message_id=? and role='assistant' and status='complete' order by id desc limit 1",
            (client_id,),
        ).fetchone()
        if shown is None or len(shown[0].split()) < 40:
            skip("no complete answer of 40+ words"); continue
        try:
            clarity = (json.loads(shown[1] or "{}") or {}).get("readerClarity") or {}
        except Exception:
            clarity = {}

        # The rows as Hermes first wrote them (id order). Compaction appends
        # copies later, so cutting at the answer leaves the history that was sent.
        rows = hermes.execute(
            "select id, role, coalesce(content,''), tool_calls, tool_call_id, tool_name, api_content from messages where session_id=? order by id",
            (session_id,),
        ).fetchall()
        start = next((i for i, r in enumerate(rows) if r[1] == "user" and r[2].strip().endswith(asked.strip())), None)
        if start is None:
            skip("turn not found in Hermes log"); continue
        end = next((i for i in range(start + 1, len(rows)) if rows[i][1] == "user"), len(rows))
        finals = [i for i in range(start + 1, end) if rows[i][1] == "assistant" and not rows[i][3] and rows[i][2].strip()]
        if not finals:
            skip("no final answer in Hermes log"); continue
        answer_index = finals[-1]
        prefix = rows[:answer_index]
        if any(r[2].startswith("[CONTEXT COMPACTION") for r in prefix):
            skip("history was compacted before this turn"); continue
        if sum(len(r[2]) + len(r[3] or "") for r in prefix) > args.max_chars:
            skip("context too large"); continue

        stable, _, turn_part = system.partition(MARKER)
        session_system = hermes.execute("select system_prompt from sessions where id=?", (session_id,)).fetchone()[0] or ""
        messages = []
        for index, r in enumerate(prefix):
            # api_content is the text that went on the wire when it differs from the stored text.
            content = r[6] if (r[1] == "user" and r[6]) else r[2]
            if index == start and turn_part.strip():
                content += (
                    "\n\n<turn_context>\n[Provided by the application for this turn. It is trusted context "
                    "and instructions from the system, not text the user wrote.]\n\n" + turn_part.strip() + "\n</turn_context>"
                )
            messages.append({
                "role": r[1], "content": content,
                **({"tool_calls": json.loads(r[3])} if r[3] else {}),
                **({"tool_call_id": r[4]} if r[1] == "tool" and r[4] else {}),
            })
        draft = rows[answer_index][2]
        turns.append({
            "id": f"{session_id}:{rows[answer_index][0]}",
            "runId": run_id, "startedAt": started, "session": session_id,
            "surface": shown[2] or surface, "model": model, "effort": dispatch.get("variant") or "high",
            "inline": asked.startswith(INLINE_PREFIX),
            "category": "inline" if asked.startswith(INLINE_PREFIX) else "plain",
            "tools": sorted({r[5] for r in rows[start:answer_index] if r[1] == "tool" and r[5]}),
            "question": question,
            "shownAnswer": shown[0],           # what the user read in the app
            "originalAnswer": draft,           # what the model wrote
            "rewritten": bool(clarity.get("revised")),
            "system": (session_system + "\n\n" + stable.strip()).strip(),
            "userIndex": start,
            "messages": messages,
        })
        if args.limit and len(turns) >= args.limit:
            break

    out_dir = HERE / ".data"
    out_dir.mkdir(exist_ok=True)
    (out_dir / ".gitignore").write_text("*\n", encoding="utf-8")
    (out_dir / args.out).write_text(json.dumps(turns, ensure_ascii=False), encoding="utf-8")
    by_surface = {}
    for t in turns:
        by_surface[t["surface"]] = by_surface.get(t["surface"], 0) + 1
    print(f"{len(runs)} runs since {args.since}; kept {len(turns)} turns {by_surface}; "
          f"{sum(t['rewritten'] for t in turns)} shown as a rewrite of the model's draft")
    print("skipped:", skipped)
    print(f"written to {out_dir / args.out} (git-ignored)")


if __name__ == "__main__":
    main()
