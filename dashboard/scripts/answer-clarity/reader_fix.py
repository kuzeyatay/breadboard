"""Find where a newcomer would stop, then let the writer fix exactly those sentences.

  python reader_fix.py --testset bond.json --draft .data/run-reader-v13-bond-gpt-6.2-sol.json \
      --out .data/run-reader-v13-fixed-bond-gpt-6.2-sol.json --base-url http://127.0.0.1:<port>/v1 [--rounds 1] [--find-only]

Earlier passes failed in two ways. A checker that also repaired (reader_audit.py v5-v8)
wrote poor prose: it named everyday words ("is called its turning rate"), bolted on
guesses and stage directions, and missed a NEW idea the draft never taught. A writer that
rewrote the whole answer from a list of stops (reader_revise.py) grew it from 390 to 830
words with more stops than before. Here the find step only finds: it lists, for every
rung the reader lacks, the sentence that teaches it and the first that relies on it, so a
skipped idea is caught mechanically, and it marks a failed check as a stop only when the
reader could not go on. The writer, holding the writing rules, replaces only the numbered
sentences a stop names; every other sentence is kept word for word by the harness itself.
Local only: the testset holds the user's own conversations.
"""
import argparse
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves this folder off the path
from reader_ledger import HERE, call  # noqa: E402

FIND = """You check an explanation for one particular reader before they see it. The reader is new to this subject and sharp: they follow anything they have been given and stop at anything they have not. They know everyday life and school mathematics. What they already have of this subject is in the reader_ledger below: KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack. Its rungs are the ideas of this subject the explanation needs.

The question they asked: "{question}"

{ledger}

The explanation, one numbered sentence per line ([paragraph] marks where a paragraph starts):
<<<
{numbered}
>>>

First, the rungs. For every rung that is not KNOWN, give the sentence that teaches it by showing it happen in a concrete case (a sentence that only mentions or uses the idea does not teach it), and the first sentence that relies on it. Write "none" when there is none.

Then make these checks. Each one lists every case in the explanation, not only the doubtful ones.
1. Terms. Every technical term the explanation hands the reader: is it handed over as a name ("is called", "we call this", "known as") at its first use, after the reader has seen what it names? An everyday word (such as "turn", "path", "faster", "share") or an idea the ledger marks KNOWN is not a technical term and must not be named.
2. Actions. Every action a person in the example takes: what reason does the explanation give, from their own situation? Whoever starts an action (makes an offer, starts a change) needs a reason to start it; when acting gains them nothing over not acting, the reason is a need that acting meets. Someone who only answers an offer and is equally well off either way needs only to be told that either is as good. The reader's own steps in a picture the explanation asks them to try need no reason.
3. Questions and pictures. Every question the explanation asks, and every "suppose", "picture", "try" or "imagine": does the reader already have everything it assumes, such as that something used to be different? Can they see what it is for? Is a case the reader was only asked to suppose later treated as what happened?
4. Numbers. Every number: is it a starting choice said as one, or worked out from numbers the reader already has, before it is used?
5. References. Every "the", "it", "this", "that", "its" or "they" that points at something: was that thing mentioned before, or only implied?
6. Causes. Every "so", "that's why", "because", "once" and "enough": is the reason given, with every step between the cause and the result that this reader could not fill in alone? Is the step that answers the question itself said outright?
7. Over-explaining. Every sentence that teaches or names something the ledger marks KNOWN, or that every adult knows.
8. Side notes. Every sentence that answering this question does not need: a fact about another part, a remark never used again, a branch the question does not ask about (a refinement, an exception, a second mechanism), a closing remark that adds a new fact, a teaser the explanation does not explain.
9. The question's words. Every word or phrase of the question that names something of this subject: which sentence shows what it is and connects it to the question's word? A word the answer never connects to what it showed leaves the reader unsure their question was answered.
10. Negations and empty sentences. Every "not", "no", "nothing", "never", "without", "can't" and "hasn't": does it deny something this reader would otherwise expect at that point? If not, it is a stop: say what is true instead. Every sentence that says nothing concrete (a vague generalization, a signpost with no content) is a stop too.

For every failed case, say whether it is a stop: true only when this reader could not go on without guessing, would understand it wrongly, or would ask "why?" and find no answer in the text; false when it could merely be smoother. Never count arithmetic the reader can do, an idea the same sentence gives, or a matter of taste. Every side note is a stop. For each stop, say what the reader needs, in terms of the story.

Reply as JSON only: {{"rungs": [{{"rung": 4, "taught": "S3", "first_relied_on": "S5"}}], "checks": [{{"check": 1, "sentence": "S2", "quote": "...", "ok": true, "stop": false, "needs": ""}}]}}"""

CHECK_NAMES = {1: "term", 2: "action", 3: "question or picture", 4: "number", 5: "reference", 6: "cause",
               7: "over-explaining", 8: "side note", 9: "question word", 10: "negation or empty sentence"}

EDIT = """You wrote the explanation below for one reader. A careful reader who is new to this subject read it and stopped at the places listed after it. Fix each stop with the smallest edit that fixes it at its root, inside the story, and keep every other sentence word for word.

How to fix a stop:
- The reader lacks a fact about the situation (what was true before, what happened, what someone needs or wants): give it just before the sentence that relies on it.
- Someone starts an action with nothing to gain: give them a reason from their own situation where they act.
- An idea the ledger marks NEW or SEEN is relied on before it is taught: teach it right there, from a concrete case the reader can picture, in one or two sentences.
- A number appears before its source: show where it comes from first.
- A question or picture whose premise or purpose is missing: give the premise, or say what it is for, just before it.
- A step is missing between a cause and its result: add that step in plain words.
- A term attached with a plain "is": hand it over with "is called" or "we call this".
- A reference with nothing to point at: introduce the thing with "a", or name it.
- A side note, or an explanation of something the reader already knows: delete it, and mend the sentences around it.
Never fix a stop by deleting what the reader needed or by asserting that it is fine. Never name an everyday word or a way of reasoning, never add people, and never add summaries or caveats. Keep your voice. Add at most about 60 words in total.

The question: "{question}"

{ledger}

Your explanation, one numbered sentence per line ([paragraph] marks where a paragraph starts):
<<<
{numbered}
>>>

Where the reader stopped:
{stops}

Reply as JSON only: {{"edits": [{{"fixes": [1], "from": "S3", "to": "S4", "text": "the text that replaces sentences S3 to S4; an empty string deletes them"}}]}}
Each edit replaces a run of whole sentences. To insert before a sentence, replace that sentence with the new text followed by the sentence itself, word for word. Edits must not overlap."""

_END = re.compile(r'[.?!](?:\*\*|\*|["”)])?(?=\s+[A-Z0-9"*$(\\“])')


def split_answer(answer: str) -> list[tuple[int, str]]:
    """[(paragraph number, sentence)], keeping every character of each sentence."""
    out = []
    for p, paragraph in enumerate(part for part in re.split(r"\n\s*\n", answer.strip()) if part.strip()):
        start = 0
        for match in _END.finditer(paragraph):
            out.append((p, paragraph[start:match.end()].strip()))
            start = match.end()
        if paragraph[start:].strip():
            out.append((p, paragraph[start:].strip()))
    return out


def join_answer(sentences: list[tuple[int, str]]) -> str:
    paragraphs: list[list[str]] = []
    last = None
    for p, sentence in sentences:
        if not sentence:
            continue
        if p != last:
            paragraphs.append([])
            last = p
        paragraphs[-1].append(sentence)
    return "\n\n".join(" ".join(paragraph) for paragraph in paragraphs)


def numbered(sentences: list[tuple[int, str]]) -> str:
    lines, last = [], None
    for n, (p, sentence) in enumerate(sentences, 1):
        if p != last:
            lines.append("[paragraph]")
            last = p
        lines.append(f"S{n} {sentence}")
    return "\n".join(lines)


def _number(value) -> int | None:
    match = re.search(r"\d+", str(value or ""))
    return int(match.group()) if match and "none" not in str(value).lower() else None


def find_stops(args, turn, answer: str, tag: str) -> tuple[list[str], dict]:
    sentences = split_answer(answer)
    found = call(args.base_url, args.model, "You check explanations for one particular reader. Reply with JSON only.",
                 FIND.format(question=turn["question"], ledger=turn.get("ledgerText", ""), numbered=numbered(sentences)),
                 tag, args.effort)
    ladder = (turn.get("ledger") or {}).get("plan", {}).get("ladder", [])
    judged = (turn.get("ledger") or {}).get("judged", {}).get("rungs", [])
    stops = []
    for entry in found.get("rungs", []):
        if not isinstance(entry, dict):
            continue
        rung = _number(entry.get("rung"))
        if not rung or rung > len(ladder):
            continue
        status = str((judged[rung - 1] if rung - 1 < len(judged) else {}).get("status", "new")).lower()
        if status == "known":
            continue
        taught, first = _number(entry.get("taught")), _number(entry.get("first_relied_on"))
        if first and (taught is None or taught > first):
            where = "is never taught" if taught is None else f"is only taught later, in S{taught}"
            stops.append(f'S{first}: this sentence relies on rung {rung}, "{ladder[rung - 1].get("idea", "")}" '
                         f"({status.upper()}), which {where}. The reader needs it taught from a concrete case first.")
    for check in found.get("checks", []):
        if isinstance(check, dict) and not check.get("ok", True) and check.get("stop"):
            name = CHECK_NAMES.get(_number(check.get("check")) or 0, "check")
            stops.append(f'{check.get("sentence", "")} "{check.get("quote", "")}": {name}. The reader needs: {check.get("needs", "")}')
    return stops, found


def apply_edits(answer: str, edits: list) -> tuple[str, list[str]]:
    sentences = split_answer(answer)
    notes, spans = [], []
    for edit in edits:
        if not isinstance(edit, dict):
            continue
        start, end = _number(edit.get("from")), _number(edit.get("to") or edit.get("from"))
        if not start or not end or start > end or end > len(sentences):
            notes.append(f"skipped edit with bad range {edit.get('from')}-{edit.get('to')}")
            continue
        spans.append((start, end, str(edit.get("text") or "").strip()))
    spans.sort()
    kept, last_end = [], 0
    for start, end, text in spans:
        if start <= last_end:
            notes.append(f"skipped overlapping edit S{start}-S{end}")
            continue
        kept.append((start, end, text))
        last_end = end
    for start, end, text in reversed(kept):
        paragraph = sentences[start - 1][0]
        sentences[start - 1:end] = [(paragraph, text)] if text else []
        notes.append(f"S{start}-S{end} -> {text[:160]!r}" if text else f"S{start}-S{end} deleted")
    return join_answer(sentences), list(reversed(notes))


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--testset", required=True)
    parser.add_argument("--draft", required=True)
    parser.add_argument("--out")
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--effort", default="high")
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--rules", default="v14", help="candidates/writing-style-<rules>.md is the writer's system prompt")
    parser.add_argument("--find-only", action="store_true", help="report the stops in the draft and change nothing")
    args = parser.parse_args()
    rules = (HERE / "candidates" / f"writing-style-{args.rules}.md").read_text(encoding="utf-8")
    writer_system = "You are Bread, the assistant in Breadboard, fixing an explanation you wrote. Writing rules:\n\n" + rules
    turns = {turn["id"]: turn for turn in json.loads((HERE / ".data" / args.testset).read_text(encoding="utf-8"))}
    drafts = json.loads(Path(args.draft).read_text(encoding="utf-8"))
    results = {}
    for turn_id, draft in drafts.items():
        turn = turns[turn_id]
        started = time.time()
        answer, history = draft["answer"], []
        for round_number in range(1, (0 if args.find_only else args.rounds) + 1):
            stops, found = find_stops(args, turn, answer, f"reader-fix-find-{turn_id}-{round_number}")
            print(f"round {round_number}: {len(stops)} stops")
            for stop in stops:
                print(f"  - {stop}")
            history.append({"answer": answer, "stops": stops, "found": found})
            if not stops:
                break
            listed = "\n".join(f"{n}. {stop}" for n, stop in enumerate(stops, 1))
            edited = call(args.base_url, args.model, writer_system,
                          EDIT.format(question=turn["question"], ledger=turn.get("ledgerText", ""),
                                      numbered=numbered(split_answer(answer)), stops=listed),
                          f"reader-fix-edit-{turn_id}-{round_number}", args.effort)
            answer, notes = apply_edits(answer, edited.get("edits", []))
            for note in notes:
                print(f"  edit: {note}")
            print(f"  now {len(answer.split())} words")
        stops, found = find_stops(args, turn, answer, f"reader-fix-find-{turn_id}-last")
        print(f"{'draft' if args.find_only else 'after the edits'}: {len(stops)} stops")
        for stop in stops:
            print(f"  - {stop}")
        history.append({"answer": answer, "stops": stops, "found": found})
        results[turn_id] = {"answer": answer, "history": history, "draft": draft["answer"],
                            "seconds": round(time.time() - started, 1)}
        print()
        print(f"{len(answer.split())} words ({results[turn_id]['seconds']} s)")
        print()
        print(answer)
    if args.out:
        Path(args.out).write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
