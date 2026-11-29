"""Build a local test set of real Breadboard turns for the answer-clarity harness.

Reads Hermes's state.db READ-ONLY and writes .data/testset.json next to this
file (the folder is git-ignored: it holds the user's own conversations and must
never be committed or sent anywhere except the local model gateway).

A test turn is the final model call of a real turn: every message Hermes held
up to, but not including, the assistant's final answer -- so tool results the
turn fetched are replayed as they were -- plus the answer that was given and,
when the same session continued, what the user said next.

  python build_testset.py [--db <state.db>] [--since 2026-11-01] [--max-chars 110000]
"""
import argparse
import json
import os
import re
import sqlite3
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_DB = Path(os.environ.get("APPDATA", "")) / "breadboard-desktop" / "Data" / "runtime" / "hermes" / "state.db"

CONFUSION = re.compile(
    r"\b(dont|don't|do not|didnt|didn't) (understand|get)\b|\bconfus|\bwhat do you mean|\bi (just )?dont get|\bsimpler\b|"
    r"\bwhy (do|are|does|is) (we|it|this|that)\b|\bhuh\b|\bhow is this true|\bso am i right|\bwhat is a\b|\bwhy\??$|\bbro\b",
    re.I,
)
SHORTEN = re.compile(r"\bkeep it short|\bshorter\b|\btoo long\b|\bin short\b|\btldr\b", re.I)
CORRECTION = re.compile(r"\bi didn'?t ask\b|\bthat'?s not what\b|\bnot what i (asked|meant)\b|\bwrong\b|\bis not\b.*\bu\b", re.I)
NOTE = re.compile(r"\bnotebook\b|\bnote this\b|\bfor my notes\b|\bwrite this down\b|\bsummar", re.I)
INLINE_PREFIX = "The user highlighted a specific excerpt"
GARDEN_PAGES = "\n\nPages in the user's own Gardens that may be the same idea"


def user_question(content: str) -> str:
    """The words the user typed, without the framing Breadboard wraps around them."""
    text = content or ""
    if "User question:" in text:
        text = text.split("User question:", 1)[1]
    return text.split(GARDEN_PAGES, 1)[0].strip()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=str(DEFAULT_DB))
    parser.add_argument("--since", default="2026-11-01")
    parser.add_argument("--max-chars", type=int, default=110_000)
    parser.add_argument("--per-category", type=int, default=8)
    parser.add_argument("--match", default="", help="keep only turns whose question matches this regex")
    parser.add_argument("--exclude", default="", help="drop turns whose question matches this regex")
    parser.add_argument("--out", default="testset.json")
    args = parser.parse_args()

    con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    since = args.since.replace("-", "") + "_"
    sessions = con.execute(
        "select id, model from sessions where source='breadboard' and id >= ? and model like 'gpt-%' order by id desc",
        (since,),
    ).fetchall()

    turns = []
    for session_id, model in sessions:
        rows = con.execute(
            "select id, role, coalesce(content,''), tool_calls, tool_call_id, tool_name from messages "
            "where session_id=? and coalesce(active,1)=1 order by timestamp, id",
            (session_id,),
        ).fetchall()
        for index, row in enumerate(rows):
            _id, role, content, tool_calls, _tcid, _tool = row
            if role != "assistant" or tool_calls or len(content.split()) < 40:
                continue
            following = rows[index + 1] if index + 1 < len(rows) else None
            if following is not None and following[1] != "user":
                continue  # not the turn's final answer
            last_user = next((i for i in range(index - 1, -1, -1) if rows[i][1] == "user"), None)
            if last_user is None:
                continue
            asked = rows[last_user][2]
            question = user_question(asked)
            if not question or question.lower() in {"continue", "go on"} or len(question) > 1200:
                continue
            if args.match and not re.search(args.match, question, re.I):
                continue
            if args.exclude and re.search(args.exclude, question, re.I):
                continue
            prefix = rows[:index]
            if sum(len(r[2]) + len(r[3] or "") for r in prefix) > args.max_chars:
                continue
            next_user = user_question(following[2]) if following is not None else None
            inline = asked.startswith(INLINE_PREFIX)
            tools = sorted({r[5] for r in rows[last_user:index] if r[1] == "tool" and r[5]})
            if next_user and (CONFUSION.search(next_user) or CORRECTION.search(next_user)):
                category = "confusion"
            elif next_user and SHORTEN.search(next_user):
                category = "shorten"
            elif NOTE.search(question):
                category = "note"
            elif inline:
                category = "inline"
            elif len(question.split()) <= 6:
                category = "short"
            else:
                category = "plain"
            turns.append({
                "id": f"{session_id}:{_id}",
                "session": session_id,
                "model": model,
                "category": category,
                "inline": inline,
                "tools": tools,
                "question": question,
                "nextUser": next_user,
                "originalAnswer": content,
                "messages": [
                    {
                        "role": r[1],
                        "content": r[2],
                        **({"tool_calls": json.loads(r[3])} if r[3] else {}),
                        **({"tool_call_id": r[4]} if r[1] == "tool" and r[4] else {}),
                    }
                    for r in prefix
                ],
            })

    picked = []
    counts = {}
    for turn in turns:  # newest sessions first
        n = counts.get(turn["category"], 0)
        if n >= args.per_category:
            continue
        counts[turn["category"]] = n + 1
        picked.append(turn)

    out_dir = HERE / ".data"
    out_dir.mkdir(exist_ok=True)
    (out_dir / ".gitignore").write_text("*\n", encoding="utf-8")
    (out_dir / args.out).write_text(json.dumps(picked, ensure_ascii=False), encoding="utf-8")
    print(f"{len(turns)} candidate turns; picked {len(picked)}: {counts}")
    print(f"written to {out_dir / args.out} (git-ignored)")


if __name__ == "__main__":
    main()
