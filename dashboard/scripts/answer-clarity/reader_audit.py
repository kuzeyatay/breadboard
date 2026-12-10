"""Second look at a drafted explanation, as the reader and as everyone in its example.

  python reader_audit.py --testset bond.json --draft .data/run-reader-v8-bond-gpt-6.2-sol.json \
      --out .data/run-reader-v8-audited-bond-gpt-6.2-sol.json --base-url http://127.0.0.1:<port>/v1

Finds what each sentence takes for granted that the reader was never given, and any
step in the worked example that has no reason inside it, then repairs only those.
Local only: the testset holds the user's own conversations.
"""
import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves this folder off the path
from reader_ledger import HERE, call  # noqa: E402

AUDIT_V1 = """You check an explanation for one particular reader before they see it. Read it as that reader: someone new to this topic, sharp, who stops at anything that does not follow. What they already have is in the reader_ledger below: KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Go through it one sentence at a time, keeping track of what is shared so far: what the ledger says they know, plus everything the explanation has already said. For each sentence, find:
1. Anything it takes for granted that is not shared yet: the meaning of a word, a thing it calls "the" or "it", a belief it argues against, the premise of a question it asks, a number it treats as given, a cause it assumes.
2. In a worked example: an event with no cause inside the example; a choice its maker would have no reason to make, or that gains them nothing without the answer saying why they go along; a number that comes from nowhere; a step carried over from a standard explanation that does not hold inside this example.
3. A person or thing called by more than one name, and any "it", "they" or "this" that could mean more than one thing.
4. A term attached with a plain "is" while the reader is only now learning it, where "is called" or "we call this" should hand it over as a name.
Then check the whole: read it as each person or part in the example in turn, and as the reader. Is any side left out, so the reader would ask "and what about them?" Is there a point where the reader would ask "why?" and the answer moves on?

Then repair the explanation with the smallest changes that fix every problem you found: establish what was taken for granted before it is used, give each choice its reason, derive each number, keep one name per thing. When a problem can only be fixed by changing the example itself, change the example and keep everything else. Keep the voice, the bold, the formulas and the order, and keep the length within about a fifth of the original unless a missing step needs more. Do not add a summary.

Reply as JSON only: {{"problems": [{{"quote": "...", "problem": "...", "fix": "..."}}], "answer": "the full repaired explanation"}}"""

# v1 caught the naming slips but padded answers with pedantry and missed a step
# copied from the usual explanation. v2 looks only for what stops a sharp newcomer.
AUDIT_V2 = """You check an explanation for one particular reader before they see it. Read it as that reader: someone new to this topic, sharp, who follows easy steps without help but stops at anything that does not add up. What they already have is in the reader_ledger below: KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Find only what would make this reader stop, reread, or distrust the explanation:
1. Something a sentence takes for granted that the reader has not been given: the meaning of a word, a thing called "the" or "it", the premise of a question or "what if" it poses, a number or comparison point it treats as given, a belief it argues against that the reader never held.
2. In the example, step into the shoes of each person in it and ask, using only what the explanation has shown: would I do this? What else could I do, and what would each option get me? Flag any move that is not their best option on what the answer shows, any move with no reason given, and any proposal that nobody in the example would make. For a thing rather than a person, flag an event with no cause inside the example. Flag any number with no source.
3. A point where nearly every newcomer's everyday sense objects ("but then I lose out") and the explanation moves on without settling it.
4. A term the reader is meeting for the first time attached with a plain "is" ("the extra is <term>") instead of being handed over as a name ("is called", "we call this").
5. A person or thing called by two names, or an "it", "they" or "this" that could point at two things.
Do not flag arithmetic the reader can follow, conversions, idealizations the explanation states, or wording that does not mislead. Do not ask for more cases, caveats, or side notes.

Then repair the explanation. Fix each problem at its root: when a step of the example has no reason inside it, rebuild that step from the example's own logic rather than adding a sentence of excuse after it; when a premise is missing, establish it before it is used or drop what needs it. Change nothing else: keep the voice, the bold, the formulas, the order, and the length within about a tenth of the original unless a missing step needs more. Do not add a summary.

Reply as JSON only: {{"problems": [{{"quote": "...", "problem": "...", "fix": "..."}}], "answer": "the full repaired explanation"}}"""

# v2 named everything it touched and invented names; v3 only hands over terms the answer already uses.
AUDIT_V3 = """You check an explanation for one particular reader before they see it. Read it as that reader: someone new to this topic, sharp, who follows easy steps without help but stops at anything that does not add up. What they already have is in the reader_ledger below: KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Find only what would make this reader stop, reread, or distrust the explanation:
1. Something a sentence takes for granted that the reader has not been given: the meaning of a word, a thing called "the" or "it", the premise of a question or "what if" it poses, a number or comparison point it treats as given, a belief it argues against that the reader never held.
2. In the example, step into the shoes of each person in it and ask, using only what the explanation has shown: would I do this? What else could I do, and what would each option get me? Flag any move that is not their best option on what the answer shows, any move with no reason given, and any proposal that nobody in the example would make. For a thing rather than a person, flag an event with no cause inside the example. Flag any number with no source.
3. A point where nearly every newcomer's everyday sense objects ("but then I lose out") and the explanation moves on without settling it.
4. A technical term the explanation already uses, attached at its first use with a plain "is" ("the extra is <term>") instead of being handed over as a name ("is called", "we call this"). Only terms the explanation already uses: leave everyday words alone, and never invent a name for something.
5. A person or thing called by two names, or an "it", "they" or "this" that could point at two things.
Do not flag arithmetic the reader can follow, conversions, idealizations the explanation states, or wording that does not mislead. Do not ask for more cases, caveats, or side notes.

Then repair the explanation. Do not add any technical term, name or label the explanation does not already use. For wording problems (items 1, 4 and 5), make the smallest edit that fixes them: a word, a clause, or at most one added sentence. For a step with no reason or cause (item 2), fix it at its root: when a step of the example has no reason inside it, rebuild that step from the example's own logic rather than adding a sentence of excuse after it; when a premise is missing, establish it before it is used or drop what needs it. Change nothing else: keep the voice, the bold, the formulas, the order, and the length within about a tenth of the original unless a missing step needs more. Do not add a summary.

Reply as JSON only: {{"problems": [{{"quote": "...", "problem": "...", "fix": "..."}}], "answer": "the full repaired explanation"}}"""
# v1-v3 asked "is anything taken for granted?", and an expert reader cannot see what it
# finds obvious: v3 itself wrote "how much extra each dollar earns" for a reader who had
# never met a per-dollar rate. v4 makes every idea in every sentence show its source.
AUDIT_V4 = """You check an explanation for one particular reader before they see it. The reader is new to this topic and sharp: they follow anything they have been given, and stop at anything they have not. What they already have is in the reader_ledger below: KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Number the sentences. For each sentence, list every idea it relies on: not only words and things, but also the relationships and ways of measuring it treats as understood, such as an amount counted per unit, a rate, one quantity growing with another, change over time, comparing two options, working backward from a result, something balancing out. For each idea give its source:
- "S<n>": an earlier sentence that gave the reader this idea, all of it, not a nearby or simpler idea;
- "known": a rung marked KNOWN in the reader_ledger;
- "everyday": something anyone knows from ordinary life without studying this subject. An idea a course on this subject would teach is never everyday, however basic it feels to you.
Any idea without one of these sources is a gap. Expect gaps: whoever understands a subject stops noticing the ideas their sentences take for granted, and this list exists to make them visible.

Also flag: the premise of a question or "what if" that the reader has not been given; a person in the example doing something the options shown give them no reason to do; a term the explanation uses that is attached at its first use with a plain "is" instead of being handed over as a name ("is called", "we call this"); a "the", "it" or "this" whose referent the reader cannot tell.

Then repair the explanation. For each gap, give the reader the missing idea just before the sentence that needs it, shown with a concrete case first (numbers, or things they can picture), in as few words as that takes; or rewrite the sentence so it no longer needs the idea. Your additions must themselves rely only on sourced ideas. Do not add any technical term, name or label the explanation does not already use. Keep the voice, the bold, the formulas and the order. Do not add summaries, caveats or side notes.

Reply as JSON only: {{"sentences": [{{"n": 1, "ideas": [{{"idea": "...", "source": "S<n>|known|everyday|GAP"}}]}}], "problems": [{{"quote": "...", "problem": "...", "fix": "..."}}], "answer": "the full repaired explanation"}}"""

# v4 found the real gaps but also flagged arithmetic and ideas a sentence itself gives,
# then repaired all of them: 392 -> 857 and 390 -> 1297 words. v5 lists the same way,
# then picks only where this reader would stop, and repairs those within a word budget.
AUDIT_V5 = """You check an explanation for one particular reader before they see it. The reader is new to this subject and sharp: they follow anything they have been given and stop at anything they have not. They are at home with everyday life and school mathematics. What they already have of this subject is in the reader_ledger below: KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Step 1, list. Number the sentences. For each sentence, list the ideas of this subject it relies on, including the ways of measuring and reasoning it treats as understood (an amount counted per unit, a rate, one quantity growing with another, comparing two options, working backward from a result, something settling into balance), and what it assumes about the situation (what happened before, why someone acts, what a "the", "it" or "this" points to). Give each a source: "S<n>" (this or an earlier sentence gave it, all of it), "known" (a KNOWN rung), "everyday" (ordinary life, or school mathematics such as arithmetic, percentages, multiplying and dividing), or "GAP". An idea a course on this subject would teach is never everyday, however basic it feels to you: whoever understands a subject stops noticing what their sentences take for granted, and this list exists to make that visible.

Step 2, choose. Pick the places where this reader would actually stop reading, at most six, most important first:
- an idea of this subject used before the reader was given it;
- a question or "what if" whose premise the reader has not been given, for example one that assumes something used to be different;
- a person in the example acting with nothing to gain and no reason from their own situation;
- a term the explanation uses, attached at its first use with a plain "is" or "that's" instead of being handed over as a name ("is called", "we call this");
- a "the", "it" or "this" whose referent the reader cannot tell, or that points at something never introduced.
Never choose arithmetic the reader can do, an idea the same sentence gives, or a matter of taste.

Step 3, repair only those places, each with the smallest change: give the missing idea just before it is needed, shown with a concrete case (numbers, or things the reader can picture); give a premise before the question that needs it, or drop the question; give a person a reason from their own situation (something they need or want), not a statement that they are willing; turn "is" into "is called". Do not explain arithmetic, and do not add technical terms or names the explanation does not already use, summaries, caveats or side notes. Everything else stays word for word. The repaired explanation is at most 60 words longer than the original.

Reply as JSON only: {{"sentences": [{{"n": 1, "ideas": [{{"idea": "...", "source": "..."}}]}}], "stops": [{{"quote": "...", "problem": "...", "fix": "..."}}], "answer": "the full repaired explanation"}}"""
# Open-ended "find every problem" reads were either blind (v1-v3) or endless (v4, v5 and
# reader_revise.py, whose Moon answer ran 390 -> 636 -> 830 words). The user's real stops
# fall into six kinds. v6 checks exactly those, case by case, and repairs only failures.
AUDIT_V6 = """You check an explanation for one particular reader before they see it. The reader is new to this subject and sharp; they know everyday life and school mathematics. What they already have of this subject is in the reader_ledger below (KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack); its rungs are the ideas of this subject the explanation needs.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Make these six checks. Each one lists every case in the explanation, not only the doubtful ones.
1. Terms. Every technical term the explanation hands the reader: is it handed over as a name at its first use ("is called", "we call this", "known as"), after the reader has seen what it names? An everyday word the reader uses in daily life is not a technical term and must not be handed over as one.
2. Ideas of the subject. For every rung that is not KNOWN: quote the first sentence that relies on it and the sentence that gives it to the reader. Is it given, with a concrete case, before or where it is first relied on? Watch for an idea squeezed into a phrase (an amount "per" something, a rate, "each one adds") before the reader has seen it happen.
3. Actions. Every action a person in the example takes: what reason does the explanation give, from their own situation, something they need or want? A rule that they are "willing", or a statement that they lose nothing, is not a reason to act.
4. Questions and pictures. Every question the explanation asks, and every "suppose", "picture" or "imagine": does the reader already have everything it assumes, such as that something used to be different? Can they see what it is for?
5. Numbers. Every number: is it a starting choice said as one, or worked out from numbers the reader already has? Does it appear before its source?
6. References. Every "the", "it", "this", "that" or "its" that points at something: was that thing mentioned before, or only implied?

Then repair every failed case with the smallest change that fixes it at its root:
- a term: hand it over with "is called" after the reader has seen the thing; stop naming an everyday word;
- an idea: give it with a concrete case just before the first sentence that relies on it;
- an action: give the person's reason from their situation where they act, and change anything the explanation says about them that conflicts with it;
- a question or picture: give its premise just before it, or say what it is for;
- a number: show where it comes from before it is used;
- a reference: introduce the thing with "a", or name it.
Never fix a case by deleting what the reader needed or by asserting that it is fine. Do not explain arithmetic, and do not add technical terms, summaries, caveats or side notes. Everything else stays word for word. The repaired explanation is at most 60 words longer than the original.

Reply as JSON only: {{"checks": [{{"check": 1, "quote": "...", "ok": true, "fix": ""}}], "answer": "the full repaired explanation"}}"""
# v6 named everyday words ("That pull is called gravity") and accepted "comes out the same" as a reason to act.
AUDIT_V7 = """You check an explanation for one particular reader before they see it. The reader is new to this subject and sharp; they know everyday life and school mathematics. What they already have of this subject is in the reader_ledger below (KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack); its rungs are the ideas of this subject the explanation needs.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Make these seven checks. Each one lists every case in the explanation, not only the doubtful ones.
1. Terms. Every technical term the explanation hands the reader: is it handed over as a name at its first use ("is called", "we call this", "known as"), after the reader has seen what it names? An everyday word, or an idea the reader_ledger marks KNOWN, is not a technical term and must not be handed over as one. Never name a phrase the explanation made up.
2. Ideas of the subject. For every rung that is not KNOWN: quote the first sentence that relies on it and the sentence that gives it to the reader. Is it given, with a concrete case, before or where it is first relied on? Watch for an idea squeezed into a phrase (an amount "per" something, a rate, "each one adds") before the reader has seen it happen.
3. Actions. Every action a person in the example takes: what reason does the explanation give, from their own situation, something they need or want? A rule that they are "willing", or a statement that they come out the same either way, is not a reason to act; the reason is then a need from their situation that makes them act.
4. Questions and pictures. Every question the explanation asks, and every "suppose", "picture" or "imagine": does the reader already have everything it assumes, such as that something used to be different? Can they see what it is for?
5. Numbers. Every number: is it a starting choice said as one, or worked out from numbers the reader already has? Does it appear before its source?
6. References. Every "the", "it", "this", "that" or "its" that points at something: was that thing mentioned before, or only implied?
7. Over-explaining. Every sentence that teaches or names something the reader_ledger marks KNOWN, or that every adult knows: it slows the reader down and talks down to them.

Then repair every failed case with the smallest change that fixes it at its root:
- a term: hand it over with "is called" after the reader has seen the thing; stop naming an everyday word;
- an idea: give it with a concrete case just before the first sentence that relies on it;
- an action: give the person's reason from their situation where they act, and change anything the explanation says about them that conflicts with it;
- a question or picture: give its premise just before it, or say what it is for;
- a number: show where it comes from before it is used;
- a reference: introduce the thing with "a", or name it;
- over-explaining: use the idea directly, or connect it in a few words to where the ledger says the reader knows it from.
Never fix a case by deleting what the reader needed or by asserting that it is fine. Do not explain arithmetic, and do not add technical terms, summaries, caveats or side notes. Everything else stays word for word. The repaired explanation is at most 60 words longer than the original.

Reply as JSON only: {{"checks": [{{"check": 1, "quote": "...", "ok": true, "fix": ""}}], "answer": "the full repaired explanation"}}"""
# v7 forced a need onto a chooser who was simply as well off either way, missed unexplained "so"s and kept side notes.
AUDIT_V8 = """You check an explanation for one particular reader before they see it. The reader is new to this subject and sharp; they know everyday life and school mathematics. What they already have of this subject is in the reader_ledger below (KNOWN ideas they can use, SEEN ideas they have met but may not hold, NEW ideas they lack); its rungs are the ideas of this subject the explanation needs.

The question they asked: "{question}"

{ledger}

The explanation:
<<<
{answer}
>>>

Make these nine checks. Each one lists every case in the explanation, not only the doubtful ones.
1. Terms. Every technical term the explanation hands the reader: is it handed over as a name at its first use ("is called", "we call this", "known as"), after the reader has seen what it names? An everyday word, or an idea the reader_ledger marks KNOWN, is not a technical term and must not be handed over as one. Never name a phrase the explanation made up.
2. Ideas of the subject. For every rung that is not KNOWN: quote the first sentence that relies on it and the sentence that gives it to the reader. Is it given, with a concrete case, before or where it is first relied on? Watch for an idea squeezed into a phrase (an amount "per" something, a rate, "each one adds") before the reader has seen it happen.
3. Actions. Every action a person in the example takes: what reason does the explanation give, from their own situation, something they need or want? A rule that they are "willing" is not a reason. When acting leaves them no better off than not acting, the reason is a need from their situation that acting meets; when two options leave them equally well off, saying that either is as good is enough.
4. Questions and pictures. Every question the explanation asks, and every "suppose", "picture" or "imagine": does the reader already have everything it assumes, such as that something used to be different? Can they see what it is for? Is a case the reader was only asked to suppose later treated as what happened?
5. Numbers. Every number: is it a starting choice said as one, or worked out from numbers the reader already has? Does it appear before its source?
6. References. Every "the", "it", "this", "that" or "its" that points at something: was that thing mentioned before, or only implied?
7. Over-explaining. Every sentence that teaches or names something the reader_ledger marks KNOWN, or that every adult knows: it slows the reader down and talks down to them.
8. Causes. Every "so", "that's why", "because", "once" and "enough": is the reason given, with every step between the cause and the result? Is the step that answers the question itself said outright?
9. Side notes. Every sentence that answering this question does not need: a fact about another part, a remark never used again, a teaser the explanation does not explain.

Then repair every failed case with the smallest change that fixes it at its root:
- a term: hand it over with "is called" after the reader has seen the thing; stop naming an everyday word;
- an idea: give it with a concrete case just before the first sentence that relies on it;
- an action: give the person's reason from their situation where they act, and change anything the explanation says about them that conflicts with it;
- a question or picture: give its premise just before it, or say what it is for;
- a number: show where it comes from before it is used;
- a reference: introduce the thing with "a", or name it;
- over-explaining: use the idea directly, or connect it in a few words to where the ledger says the reader knows it from;
- a cause: give the missing step where the reader needs it;
- a side note: delete it.
Never fix a case by deleting what the reader needed or by asserting that it is fine. Give a missing premise as what happened, not as a guess. Never name a way of reasoning ("that is working backward"), and never add people or a second copy of the same people. Do not explain arithmetic, and do not add technical terms, summaries, caveats or side notes. Everything else stays word for word. The repaired explanation is at most 60 words longer than the original.

Reply as JSON only: {{"checks": [{{"check": 1, "quote": "...", "ok": true, "fix": ""}}], "answer": "the full repaired explanation"}}"""
AUDITS = {"v1": AUDIT_V1, "v2": AUDIT_V2, "v3": AUDIT_V3, "v4": AUDIT_V4, "v5": AUDIT_V5, "v6": AUDIT_V6, "v7": AUDIT_V7, "v8": AUDIT_V8}


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--testset", required=True)
    parser.add_argument("--draft", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--effort", default="high")
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--audit", default="v8", choices=sorted(AUDITS))
    args = parser.parse_args()
    turns = {turn["id"]: turn for turn in json.loads((HERE / ".data" / args.testset).read_text(encoding="utf-8"))}
    drafts = json.loads(Path(args.draft).read_text(encoding="utf-8"))
    results = {}
    for turn_id, draft in drafts.items():
        turn = turns[turn_id]
        started = time.time()
        answer, rounds = draft["answer"], []
        for round_number in range(1, args.rounds + 1):
            checked = call(args.base_url, args.model, "You check explanations for one reader. Reply with JSON only.",
                           AUDITS[args.audit].format(question=turn["question"], ledger=turn.get("ledgerText", ""), answer=answer),
                           f"reader-audit-{turn_id}-{round_number}", args.effort)
            gaps = [(entry.get("n"), idea.get("idea")) for entry in checked.get("sentences", []) if isinstance(entry, dict)
                    for idea in entry.get("ideas", []) if isinstance(idea, dict) and str(idea.get("source", "")).upper() == "GAP"]
            problems = checked.get("problems") or checked.get("stops") or [
                {"quote": check.get("quote", ""), "problem": f"check {check.get('check')} failed", "fix": check.get("fix", "")}
                for check in checked.get("checks", []) if isinstance(check, dict) and not check.get("ok")]
            rounds.append({"gaps": gaps, "problems": problems, "sentences": checked.get("sentences", [])})
            print(f"round {round_number}: {len(gaps)} gaps listed, {len(problems)} chosen to fix")
            for n, idea in gaps:
                print(f"  gap in S{n}: {idea}")
            for problem in problems:
                print(f"  - {problem.get('quote', '')!r}: {problem.get('problem', '')}")
            if checked.get("answer"):
                answer = checked["answer"]
            if not gaps and not problems:
                break
        results[turn_id] = {"answer": answer, "rounds": rounds, "problems": [p for r in rounds for p in r["problems"]],
                            "draft": draft["answer"], "seconds": round(time.time() - started, 1)}
        print()
        print(f"{len(answer.split())} words after {len(rounds)} round(s) ({results[turn_id]['seconds']} s)")
        print()
        print(answer)
    Path(args.out).write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
