"""A newcomer's read finds where they stop; the writer rewrites the whole answer.

  python reader_revise.py --testset bond.json --draft .data/run-reader-v10-bond-gpt-6.2-sol.json \
      --out .data/run-reader-v10-revised-bond-gpt-6.2-sol.json --base-url http://127.0.0.1:<port>/v1 [--rounds 2]

reader_audit.py v1-v5 repaired locally, and local repairs went wrong in a
consistent way: they deleted a question instead of giving its premise, asserted
"neither of you ends up with less" instead of giving someone a reason to act, or
put a number in before its source. Here the check only finds the stops, and the
writer, holding the writing rules and the ledger, rewrites the whole answer so
each stop is fixed where it belongs in the story. A last read reports what is left.
Local only: the testset holds the user's own conversations.
"""
import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves this folder off the path
from reader_ledger import HERE, call  # noqa: E402

FIND = """You read an explanation as one particular reader, to find every place where they would stop. The reader is new to this subject and sharp: they follow anything they have been given and stop at anything they have not. They are at home with everyday life and school mathematics. What they already have of this subject is in the reader_ledger below: KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Step 1, list. Number the sentences. For each sentence, list the ideas of this subject it relies on, including the ways of measuring and reasoning it treats as understood (an amount counted per unit, a rate, one quantity growing with another, comparing two options, working backward from a result, something settling into balance), and what it assumes about the situation (what was true before, why someone acts, where a number comes from, what a "the", "it" or "this" points to). Give each a source: "S<n>" (this or an earlier sentence gave it, all of it), "known" (a KNOWN rung), "everyday" (ordinary life, or school mathematics such as arithmetic, percentages, multiplying and dividing), or "GAP". An idea a course on this subject would teach is never everyday, however basic it feels to you: whoever understands a subject stops noticing what their sentences take for granted, and this list exists to make that visible.

Step 2, stops. From the gaps and from these problems, list every place where this reader would stop reading, most important first:
- an idea of this subject used before the reader was given it;
- a question or "what if" whose premise the reader has not been given, for example one that assumes something used to be different;
- a person in the example acting with nothing to gain and no reason from their own situation;
- a number that appears before the reader can tell where it comes from;
- a step or picture whose purpose the reader cannot see when they reach it;
- a term attached at its first use with a plain "is" or "that's" instead of being handed over as a name ("is called", "we call this");
- a "the", "it" or "this" whose referent the reader cannot tell, or that points at something never introduced.
Never list arithmetic the reader can do, an idea the same sentence gives, or a matter of taste. For each stop, say what the reader needs to be given, in terms of the story.

Reply as JSON only: {{"sentences": [{{"n": 1, "ideas": [{{"idea": "...", "source": "..."}}]}}], "stops": [{{"quote": "...", "problem": "...", "needs": "..."}}]}}"""

REVISE = """You wrote the explanation below for one reader. A careful reader who is new to this subject read it and stopped at the places listed after it. Rewrite the explanation so this reader never stops.

Fix each stop at its root, inside the story:
- When the reader lacks a fact about the situation (something that was true before, something that happened, what a person needs or wants), give it before the step that relies on it.
- When a person acts with nothing to gain, give them a reason from their own situation.
- When an idea of the subject is used before it is given, show it with a concrete case first (numbers, or things the reader can picture), then say it in general.
- When a number appears before its source, show where it comes from first.
- When a step's purpose is unclear, say what question it answers before taking it.
- When a term is attached with a plain "is", hand it over with "is called" or "we call this".
Never fix a stop by deleting what the reader needed, or by asserting that a step is fine. Keep everything that already works, keep the voice, and stay within about 15% of the current length. Follow the writing rules you were given.

The question: "{question}"

{ledger}

Your explanation:
<<<
{answer}
>>>

Where the reader stopped:
{stops}

Reply as JSON only: {{"answer": "the full rewritten explanation"}}"""


def find_stops(args, turn, answer, tag):
    found = call(args.base_url, args.model, "You read explanations as one particular reader. Reply with JSON only.",
                 FIND.format(question=turn["question"], ledger=turn.get("ledgerText", ""), answer=answer), tag, args.effort)
    return [stop for stop in found.get("stops", []) if isinstance(stop, dict)]


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--testset", required=True)
    parser.add_argument("--draft", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--effort", default="high")
    parser.add_argument("--rounds", type=int, default=2)
    parser.add_argument("--rules", default="v10", help="candidates/writing-style-<rules>.md is the writer's system prompt")
    args = parser.parse_args()
    rules = (HERE / "candidates" / f"writing-style-{args.rules}.md").read_text(encoding="utf-8")
    writer_system = "You are Bread, the assistant in Breadboard, revising an explanation you wrote. Writing rules:\n\n" + rules
    turns = {turn["id"]: turn for turn in json.loads((HERE / ".data" / args.testset).read_text(encoding="utf-8"))}
    drafts = json.loads(Path(args.draft).read_text(encoding="utf-8"))
    results = {}
    for turn_id, draft in drafts.items():
        turn = turns[turn_id]
        started = time.time()
        answer, history = draft["answer"], []
        for round_number in range(1, args.rounds + 1):
            stops = find_stops(args, turn, answer, f"reader-revise-find-{turn_id}-{round_number}")
            print(f"round {round_number}: {len(stops)} stops")
            for stop in stops:
                print(f"  - {stop.get('quote', '')!r}: {stop.get('problem', '')} | needs: {stop.get('needs', '')}")
            history.append({"answer": answer, "stops": stops})
            if not stops:
                break
            listed = "\n".join(f"{n}. At \"{stop.get('quote', '')}\": {stop.get('problem', '')} The reader needs: {stop.get('needs', '')}"
                               for n, stop in enumerate(stops, 1))
            revised = call(args.base_url, args.model, writer_system,
                           REVISE.format(question=turn["question"], ledger=turn.get("ledgerText", ""), answer=answer, stops=listed),
                           f"reader-revise-write-{turn_id}-{round_number}", args.effort)
            answer = revised.get("answer") or answer
            print(f"  rewritten: {len(answer.split())} words")
        else:
            stops = find_stops(args, turn, answer, f"reader-revise-find-{turn_id}-last")
            print(f"after the last rewrite: {len(stops)} stops")
            for stop in stops:
                print(f"  - {stop.get('quote', '')!r}: {stop.get('problem', '')} | needs: {stop.get('needs', '')}")
            history.append({"answer": answer, "stops": stops})
        results[turn_id] = {"answer": answer, "history": history, "draft": draft["answer"],
                            "seconds": round(time.time() - started, 1)}
        print()
        print(f"{len(answer.split())} words ({results[turn_id]['seconds']} s)")
        print()
        print(answer)
    Path(args.out).write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
