"""Reader ledger: estimate what this reader already has for the ideas an answer needs.

  python reader_ledger.py --testset bond.json --base-url http://127.0.0.1:<port>/v1 [--model gpt-6.2-sol]

For each turn in the test set:
 1. A planning call lists the ideas a reader needs for the question, in the order a
    teacher would introduce them, with the sense meant and the words to search for.
 2. Evidence is gathered READ-ONLY from the user's own data: their own messages,
    Bread's earlier answers, Garden notes and source books (semantic chunks), pages
    they marked understood, questions asked on highlighted passages, and recent
    screen activity. The turn's own chat is left out (it is in the request already).
 3. A judging call sorts each idea into known / seen / new, checking that each hit
    means the same thing (the "power" of a statistical test is not electrical power).
    Exposure is not knowledge: being told something or having it in a note is "seen".

The result is stored on the turn as "ledger" (structured) and "ledgerText" (the
turn-context block the `reader` replay arm adds). Output stays in the git-ignored
.data folder: it holds the user's own data and goes nowhere but the local gateway.
"""
import argparse
import json
import os
import re
import sqlite3
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("APPDATA", "")) / "breadboard-desktop" / "Data"


def snippet(text: str, term: str, width: int = 110) -> str:
    match = re.search(re.escape(term), text or "", re.I)
    if not match:
        return (text or "")[: width * 2].replace("\n", " ")
    start, end = max(0, match.start() - width), min(len(text), match.end() + width)
    return ("..." if start else "") + text[start:end].replace("\n", " ") + ("..." if end < len(text) else "")


def call(base_url: str, model: str, system: str, user: str, session: str, effort: str = "low") -> dict:
    body = json.dumps({
        "model": model, "stream": False, "reasoning_effort": effort,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
    }).encode("utf-8")
    request = urllib.request.Request(f"{base_url}/chat/completions", data=body, method="POST", headers={
        "Content-Type": "application/json", "Authorization": "Bearer local",
        "X-Session-Id": session, "X-Breadboard-Origin": "answer-clarity",
    })
    with urllib.request.urlopen(request, timeout=300) as response:
        content = json.loads(response.read())["choices"][0]["message"]["content"]
    content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip())
    return json.loads(content[content.find("{"): content.rfind("}") + 1])


PLAN_V4 = """A reader asked: "{question}"
Earlier in this chat: {history}

Plan the explanation as a ladder for a complete newcomer: the rungs someone who has never met this topic would climb, in the order a good teacher would take them, starting from ordinary life. Keep the rungs small; a rung is one idea, not a topic. For every unfamiliar thing the question or the answer mentions, include a rung for what it is and what it is for, and a rung for each way it can change and why it changes. Include the rungs a calculation or derivation in the answer would rest on.

For each rung give:
- "idea": the idea in a short phrase
- "sense": the exact meaning here, so another meaning of the same words can be told apart
- "question": the question a newcomer would be asking just before this rung, in their own everyday words
- "search": two to four words or short phrases the reader might have met it under, for searching their notes
- "load_bearing": true when the conclusion depends on it

Also give "kind": "lookup" when the question asks for a fact, else "explanation"; and "everyday_starts": two or three situations from ordinary life to begin from that use none of the unfamiliar words.

Reply as JSON only: {{"kind": "...", "ladder": [{{"idea": "...", "sense": "...", "question": "...", "search": ["..."], "load_bearing": true}}], "everyday_starts": ["..."]}}
Usually five to ten rungs; a narrow follow-up may need only two or three."""

PLAN_V5 = """A reader asked: "{question}"
Earlier in this chat: {history}

First, picture the whole situation the way someone who understands it, rather than someone who remembers it, would: who and what is involved, what each one wants or does, what else each could do, what each gains or gives up as things change, and why the result has to come out the way it does.

Then plan the explanation as a ladder for a complete newcomer: the rungs someone who has never met this topic would climb, in the order a good teacher would take them, starting from ordinary life. Keep the rungs small; a rung is one idea, not a topic. For every unfamiliar thing the question or the answer mentions, include a rung for what it is and what it is for, and a rung for each way it can change and why it changes. Include the rungs a calculation or derivation in the answer would rest on. Phrase every rung as something that is true, never as the correction of a mistake this reader has not made.

For each rung give:
- "idea": the idea in a short phrase
- "sense": the exact meaning here, so another meaning of the same words can be told apart
- "question": the question a newcomer would be asking just before this rung, in their own everyday words
- "search": two to four words or short phrases the reader might have met it under, for searching their notes
- "load_bearing": true when the conclusion depends on it

Also give:
- "kind": "lookup" when the question asks for a fact, else "explanation"
- "cast": everyone and everything in the situation, each as {{"who": "...", "wants_or_does": "...", "could_instead": "...", "gains_or_gives_up": "..."}}
- "why_questions": the questions a newcomer would ask about the situation itself, above all "why would anyone do that?" and "what does each side get out of it?", each as {{"question": "...", "answer": "..."}}
- "inevitable": one or two sentences on why the result has to come out this way, so that a reader could have predicted it
- "everyday_starts": two or three situations from ordinary life to begin from that use none of the unfamiliar words

Reply as JSON only: {{"kind": "...", "cast": [...], "why_questions": [...], "inevitable": "...", "ladder": [{{"idea": "...", "sense": "...", "question": "...", "search": ["..."], "load_bearing": true}}], "everyday_starts": ["..."]}}
Usually five to ten rungs; a narrow follow-up may need only two or three."""

PLAN_V6 = (PLAN_V5
    .replace("First, picture the whole situation the way someone who understands it, rather than someone who remembers it, would: who and what is involved, what each one wants or does, what else each could do, what each gains or gives up as things change, and why the result has to come out the way it does.",
             "First, work out what makes the result happen, the way someone who understands it, rather than someone who remembers it, would: a principle that has to hold, a limit that can't be crossed, a balance that things settle into, or the decisions of the people involved. Not every topic has people in it; give people motives only when their decisions drive the result.")
    .replace('''- "cast": everyone and everything in the situation, each as {{"who": "...", "wants_or_does": "...", "could_instead": "...", "gains_or_gives_up": "..."}}
- "why_questions": the questions a newcomer would ask about the situation itself, above all "why would anyone do that?" and "what does each side get out of it?", each as {{"question": "...", "answer": "..."}}
- "inevitable": one or two sentences on why the result has to come out this way, so that a reader could have predicted it
''', '''- "driver": what makes the result happen, in one or two sentences, so that a reader who grasps it could predict the result
- "why_questions": the "why?" questions a newcomer would ask about the situation itself (why does that happen, why must it be so, and only where people decide, why would they and what does it get them), each as {{"question": "...", "answer": "..."}}, answered from the driver
''')
    .replace('{{"kind": "...", "cast": [...], "why_questions": [...], "inevitable": "...", "ladder"', '{{"kind": "...", "driver": "...", "why_questions": [...], "ladder"'))
assert PLAN_V6 != PLAN_V5 and "cast" not in PLAN_V6 and "inevitable" not in PLAN_V6

PLAN_V7 = (PLAN_V6
    .replace('''- "why_questions": the "why?" questions''', '''- "sides": every side that takes part (each party to an exchange, each observer who sees it differently, each part of a system that acts on another), each as {{"side": "...", "view": "what the situation looks like from this side; for someone who decides, why they act and what they gain or give up"}}
- "fit": how the sides fit together: the one result all of them agree on, and why
- "why_questions": the "why?" questions''')
    .replace('{{"kind": "...", "driver": "...", "why_questions": [...], "ladder"', '{{"kind": "...", "driver": "...", "sides": [...], "fit": "...", "why_questions": [...], "ladder"'))
assert PLAN_V7 != PLAN_V6 and '"sides"' in PLAN_V7

PLAN_V8 = (PLAN_V7
    .replace('''- "everyday_starts":''', '''- "example": the worked example a good teacher would build the explanation on, designed as a small world that runs on its own logic, as a list of steps, each {{"step": "what happens", "why": "its cause inside this world, or the chooser's options, reason, and what the choice gets them", "numbers": "each number used and where it comes from: a starting choice, or derived from earlier steps"}}. Before giving it, check it from every side: nobody does anything they would have no reason to do, no number appears without a source, and no step relies on something the example has not shown yet. Never carry a step over from a standard textbook explanation unless it holds inside this example. Give an empty list when the question needs no example.
- "everyday_starts":''')
    .replace('"why_questions": [...], "ladder"', '"why_questions": [...], "example": [...], "ladder"'))
assert PLAN_V8 != PLAN_V7 and '"example"' in PLAN_V8

def _plan_v9() -> str:
    """v8 left the result checked from one side only: a chooser's options were listed
    without what each gets them, so a step copied from the usual explanation looked fine."""
    plan = PLAN_V8
    for old, new in (
        ('''each as {{"side": "...", "view": "what the situation looks like from this side; for someone who decides, why they act and what they gain or give up"}}''',
         '''each as {{"side": "...", "view": "what the situation looks like from this side", "options": "only for someone who decides: every option they have at the moment that matters and what each one gets them, measured on one common scale (the same units at the same point in time), counting what they could go on to do with anything they receive or keep", "response": "only for a part that does not decide: what acts on it and how it responds"}}'''),
        ('''- "fit": how the sides fit together: the one result all of them agree on, and why''',
         '''- "fit": the result, checked from every side in turn, as a list of {{"side": "...", "why": "for someone who decides, why this result is the best they can do, using their options above; for a part that does not decide, why it ends up in this state and what keeps it there"}}. If any side would do better by choosing differently, or anything is still pushed to change, it is not the result yet: rethink it'''),
        ('''(why does that happen, why must it be so, and only where people decide, why would they and what does it get them), each as {{"question": "...", "answer": "..."}}, answered from the driver''',
         '''(why does that happen, why must it be so, and only where people decide, why would they and what does it get them), and the doubts their everyday sense will raise at a particular step (only doubts nearly every newcomer has, never ones they would not think of), each as {{"question": "in the newcomer's words", "answer": "..."}}, answered from the driver'''),
        ('''- "example": the worked example''',
         '''- "usual_explanation": how this is usually explained, step by step, each as {{"step": "...", "holds": "yes, or why it fails inside a concrete example: someone doing what their options give them no reason to do, a number or comparison point with no source in the example, a premise the reader was never given, or a side left out"}}
- "example": the worked example'''),
        ('''"why": "its cause inside this world, or the chooser's options, reason, and what the choice gets them"''',
         '''"why": "its cause inside this world; for a choice, the chooser's options and what each gets them, measured as in sides, and why they pick this one"'''),
        ('''Before giving it, check it from every side:''',
         '''When the question asks why something changes, work out the value before and the value after by the same logic, so the change follows from what changed in the world. Nobody in the example uses a number or comparison point they have no reason to care about at that moment, such as what something used to be. Keep only the steps of the usual explanation that hold; rebuild the rest from the example's own logic. Before giving it, check it from every side:'''),
        ('''"fit": "...", "why_questions": [...], "example": [...]''',
         '''"fit": [...], "why_questions": [...], "usual_explanation": [...], "example": [...]'''),
    ):
        assert plan.count(old) == 1, old[:80]
        plan = plan.replace(old, new)
    return plan


PLAN_V9 = _plan_v9()
def _plan_v10() -> str:
    """v9 bundled "what it is" and "how it is measured" into one rung, the judge marked
    the bundle by its familiar half, and the writer copied the rung's compressed sense."""
    plan = PLAN_V9
    for old, new in (
        ("Keep the rungs small; a rung is one idea, not a topic.",
         "Keep the rungs small; a rung is one idea, not a topic. When saying a rung takes two ideas (what a thing is and how it is measured or counted, what happens and why it happens), make it two rungs. Ways of measuring and reasoning are ideas too and get their own rungs: an amount counted per unit, a rate, a proportion, comparing two options at the same point in time, working backward from a result."),
        ('''- "sense": the exact meaning here, so another meaning of the same words can be told apart''',
         '''- "sense": the exact meaning here, so another meaning of the same words can be told apart, said the way you would show it to a complete newcomer: a concrete case first (numbers, or things they can picture), then the general idea'''),
    ):
        assert plan.count(old) == 1, old[:80]
        plan = plan.replace(old, new)
    return plan


PLAN_V10 = _plan_v10()
def _plan_v11() -> str:
    """v10 tied each rung's sense to this question, so the judge rated the application, not
    the idea (torque the reader uses in their own notes came out new), and its example gave
    nobody a reason to act when acting gained them nothing."""
    plan = PLAN_V10
    for old, new in (
        ('''- "sense": the exact meaning here, so another meaning of the same words can be told apart, said the way you would show it to a complete newcomer: a concrete case first (numbers, or things they can picture), then the general idea''',
         '''- "sense": the general idea in plain words, with an everyday case of it from outside this question (numbers, or things they can picture), so another meaning of the same words can be told apart. A rung is the general idea; applying it to this question is the explanation's job, not part of the rung'''),
        ("for someone who decides, why this result is the best they can do, using their options above;",
         "for someone who decides, what makes them act at all and why this result is the best they can get, using their options above;"),
        ("When the question asks why something changes, work out the value before",
         "Start the example from what sets it going: what each person who acts needs or wants that makes them act (when acting gains them nothing over not acting, that need is their only reason, so it must be there), and for a state that something settles into, what it was like before and what started the change, told as what really happened when it did. When the question asks why something changes, work out the value before"),
    ):
        assert plan.count(old) == 1, old[:80]
        plan = plan.replace(old, new)
    return plan


PLAN_V11 = _plan_v11()
def _plan_v12() -> str:
    """v11's bond plan invented a need for a buyer who was simply as well off either way, then
    replayed the whole trade with a second pair; its Moon plan kept sides that change nothing
    (the larger body's own small loop, edge views) and framed the earlier spin as a model."""
    plan = PLAN_V11
    for old, new in (
        ('''- "sides": every side that takes part (each party to an exchange, each observer who sees it differently, each part of a system that acts on another), each as''',
         '''- "sides": every side the result depends on (each party to an exchange, each observer whose view the question is about, each part of a system whose action on another changes the result; leave out motions, views and parts the answer does not need), each as'''),
        ("Start the example from what sets it going: what each person who acts needs or wants that makes them act (when acting gains them nothing over not acting, that need is their only reason, so it must be there), and for a state that something settles into, what it was like before and what started the change, told as what really happened when it did.",
         "Start the example from what sets it going. For each person who acts, give the need or want that makes them act, as a plain clause from their own situation that adds no new numbers (someone who moves abroad next week and can't take their bike along). When acting gains them nothing over not acting, that need is their only reason, so it must be there; when two options leave them equally well off, say that either is as good, and don't invent a need to break the tie. For a state that something settles into, say what it was like before as what really happened, or, when that is not known, show that it ends up in this state from a start on either side of it; never build on a \"suppose\" and then treat it as what happened."),
        ("so the change follows from what changed in the world.",
         "so the change follows from what changed in the world. To get the after, redo only the steps that set the value, with the one thing that changed; don't replay the rest of the story."),
        ("Give an empty list when the question needs no example.",
         "Give an empty list when the question needs no example. Use the fewest people, quantities and steps that reach the result: every number must be one the explanation needs, and a quantity nobody needs to reach the result (an amount left over, a total nobody asked about) costs the reader attention without helping."),
        ("Reply as JSON only:",
         "Before replying, cut every side, step, number and why-question that answering this question does not need." + chr(10) + chr(10) + "Reply as JSON only:"),
    ):
        assert plan.count(old) == 1, old[:80]
        plan = plan.replace(old, new)
    return plan


PLAN_V12 = _plan_v12()
def _plan_v13() -> str:
    """v12's tie rule let the one who starts an exchange be indifferent too, so nothing started
    it; its causes were compressed ("these differences stretch it") and its opener went unused."""
    plan = PLAN_V12
    for old, new in (
        ("When acting gains them nothing over not acting, that need is their only reason, so it must be there; when two options leave them equally well off, say that either is as good, and don't invent a need to break the tie.",
         "Whoever sets the action going (makes the offer, starts the change) needs a reason from their own situation to start it; when acting gains them nothing over not acting, that need is their only reason, so it must be there. Someone who only answers an offer and is equally well off accepting or not needs no invented need: say that either is as good."),
        ("show that it ends up in this state from a start on either side of it;",
         "show that it ends up in this state from a start on either side of it, and ask why it is in this state rather than another, not what made it so;"),
        ('"why": "its cause inside this world; for a choice,',
         '"why": "its cause inside this world, as a chain of single steps the reader can picture with none skipped (not \'the gap closes\' but which one speeds up and which one waits); for a choice,'),
        ('- "everyday_starts": two or three situations from ordinary life to begin from that use none of the unfamiliar words',
         '- "everyday_starts": two or three situations from ordinary life to begin from that use none of the unfamiliar words and already have the shape of the answer in miniature, so the explanation can grow out of them; an opener the explanation would not build on is a side note'),
    ):
        assert plan.count(old) == 1, old[:80]
        plan = plan.replace(old, new)
    return plan


PLAN_V13 = _plan_v13()
PLAN_V14 = PLAN_V13.replace(
    "Give an empty list when the question needs no example.",
    "Build the example on the real thing whenever the reader can picture it; a stand-in (a toy, a model) adds a step of translation, so use one only when the real thing can't be pictured. Give an empty list when the question needs no example.")
assert PLAN_V14 != PLAN_V13
PLANS = {"v4": PLAN_V4, "v5": PLAN_V5, "v6": PLAN_V6, "v7": PLAN_V7, "v8": PLAN_V8, "v9": PLAN_V9, "v10": PLAN_V10, "v11": PLAN_V11, "v12": PLAN_V12, "v13": PLAN_V13, "v14": PLAN_V14}

JUDGE = """You estimate what one particular reader already knows, from traces in their own data. Reply with JSON only.

The question they asked: "{question}"

Below is a ladder of rungs an explanation could climb, each with the evidence found in their data. The sources, from strongest to weakest:
- their own messages: they used the words themselves (a message asking what something means counts against knowing it)
- pages they marked understood
- reading time: sections of their Garden pages, PDF pages and websites they spent attended time on; "coverage" compares that time with how long the words take to read (1.0 = read once at a normal pace)
- Bread's earlier answers to them: they were told it, which is not the same as knowing it; "read" says how long they actually spent on that answer
- questions they asked on highlighted passages: they engaged, and often were confused
- their Garden notes and source books: exposure at most; they may never have read that part
- recent screen activity: it was on their screen
The Garden named test2 is a test area where many chats were run by automated tests; give its evidence little weight.

Rules:
- Check the sense. A hit counts only when it means the same idea (for example, the "power" of a statistical test in a statistics book is a different idea from electrical power).
- known: clear evidence they can use the idea themselves (their own correct use, a page marked understood), or it is everyday knowledge any adult has.
- seen: they were probably exposed to it in the same sense (told by Bread, read with good coverage, in their notes), but nothing shows they can use it.
- new: no evidence in the same sense.
- When unsure, choose the safer status (seen over known, new over seen), above all for load-bearing rungs.
- A load-bearing rung is known only with evidence from the reader's own data. Being everyday knowledge makes it seen at most: they may know the word without knowing the idea well enough to build on it.

For each rung give its status and a one-line reason in plain words naming the strongest evidence. Then pick the best starting point for this reader: an everyday situation, or something they already know. The start must use none of the words of the rungs you marked new.

Rungs and evidence:
{evidence}

Reply as JSON only: {{"rungs": [{{"idea": "...", "status": "known|seen|new", "reason": "..."}}], "start": "..."}}"""
# The v9 judge wrote "nothing shows the reader using an annual rate per dollar" and still said seen.
JUDGE_V10 = JUDGE.replace(
    "- When unsure, choose the safer status",
    "- Judge the whole rung. Seen or known needs evidence for all of it, not for a simpler or nearby idea. If your reason says any part of the rung is missing from the evidence, the rung is new.\n- When unsure, choose the safer status")
assert JUDGE_V10 != JUDGE
# v10 called torque new for a reader whose own notes use it, and gravity only seen.
JUDGE_V11 = JUDGE_V10.replace(
    "- A load-bearing rung is known only with evidence from the reader's own data. Being everyday knowledge makes it seen at most: they may know the word without knowing the idea well enough to build on it.",
    "- Judge the rung's general idea, not its use in this question: applying it here is the explanation's job. Evidence that they use the idea in another setting (another subject, another example) counts in full."
    + chr(10) + "- A load-bearing rung is known with evidence from the reader's own data, or when every adult uses it in daily life and the explanation needs nothing beyond that everyday sense (a push speeds something up, a longer queue means a longer wait). Otherwise everyday familiarity makes it seen at most: they may know the word without knowing the idea well enough to build on it.")
assert JUDGE_V11 != JUDGE_V10
# v13 rated the pieces of the question's own subject KNOWN from everyday sense, so the answer
# used the subject's name without ever saying what it is.
JUDGE_V14 = JUDGE_V11.replace(
    "Otherwise everyday familiarity makes it seen at most",
    "A rung that says what the question's own subject is, or what it is made of, is known only with evidence that the reader uses that subject itself: asking the question shows they want it explained. Otherwise everyday familiarity makes it seen at most")
assert JUDGE_V14 != JUDGE_V11


READING_WPM = 200  # dashboard/src/lib/reading-dwell.ts


def reading_depth(active_ms: int, words: int) -> tuple:
    """Same thresholds as the app: coverage 1.0 = read once at a normal pace."""
    if words > 0:
        coverage = round(active_ms / (words / READING_WPM * 60_000), 2)
        return coverage, "read" if coverage >= 0.6 else "skimmed" if coverage >= 0.25 else "glanced"
    return None, "read" if active_ms >= 60_000 else "skimmed" if active_ms >= 15_000 else "glanced"


def has_table(db, name: str) -> bool:
    return db.execute("select 1 from sqlite_master where type = 'table' and name = ?", (name,)).fetchone() is not None


def gather(db, idea: dict, conversation_id: int, gardens: dict, user_id: int = 1) -> dict:
    found = {"own_messages": [], "bread_answers": [], "reading_time": [], "garden_notes": [], "understood_pages": [],
             "highlight_questions": [], "screen_activity": []}
    reading = has_table(db, "reading_dwell")
    seen_reading = set()
    for term in [t for t in idea.get("search", []) if isinstance(t, str) and len(t) >= 3][:4]:
        pattern = f"%{term}%"
        for content, created, garden_id in db.execute(
            "select m.content, m.created_at, c.default_garden_id from conversation_messages m join conversations c on c.id = m.conversation_id "
            "where m.role = 'user' and m.conversation_id != ? and m.content like ? order by m.id desc limit 3", (conversation_id, pattern)):
            found["own_messages"].append({"date": created[:10], "where": gardens.get(garden_id, "Terminal"), "text": snippet(content, term)})
        for message_id, content, created, garden_id, title in db.execute(
            "select m.id, m.content, m.created_at, c.default_garden_id, c.title from conversation_messages m join conversations c on c.id = m.conversation_id "
            "where m.role = 'assistant' and m.conversation_id != ? and m.content like ? order by m.id desc limit 3", (conversation_id, pattern)):
            answer = {"date": created[:10], "chat": title, "where": gardens.get(garden_id, "Terminal"), "text": snippet(content, term)}
            read = db.execute(
                "select active_ms, words, sessions from reading_dwell where user_id = ? and kind = 'chat' and source = ? and section = ''",
                (user_id, f"msg_{message_id}")).fetchone() if reading else None
            if read:
                coverage, depth = reading_depth(read[0], read[1])
                answer["read"] = {"minutes": round(read[0] / 60_000, 1), "coverage": coverage, "depth": depth, "sessions": read[2]}
            found["bread_answers"].append(answer)
        if reading:
            # Time this reader spent on a page section, website or PDF that mentions the idea:
            # by its own title, heading or on-screen text, or (Garden pages) by the note's content.
            rows = db.execute(
                "select r.kind, r.source, r.section, r.title, r.heading, r.words, r.active_ms, r.sessions, r.last_read_at, r.excerpt "
                "from reading_dwell r where r.user_id = ? and r.kind != 'chat' and (r.title like ? or r.heading like ? or r.excerpt like ?) "
                "union select r.kind, r.source, r.section, r.title, r.heading, r.words, r.active_ms, r.sessions, r.last_read_at, s.content "
                "from reading_dwell r join semantic_chunks s on s.page_title = r.title and (r.heading = '' or s.heading = r.heading or s.section_title = r.heading) "
                "where r.user_id = ? and r.kind = 'garden' and s.content like ? "
                "order by 7 desc limit 4", (user_id, pattern, pattern, pattern, user_id, pattern)).fetchall()
            for kind, source, section, title, heading, words, active_ms, sessions, last_read_at, text in rows:
                if (kind, source, section) in seen_reading:
                    continue
                seen_reading.add((kind, source, section))
                coverage, depth = reading_depth(active_ms, words)
                found["reading_time"].append({
                    "kind": kind, "page": title, "section": heading, "minutes": round(active_ms / 60_000, 1),
                    "coverage": coverage, "depth": depth, "sessions": sessions,
                    "last_read": __import__("datetime").datetime.fromtimestamp(last_read_at / 1000).strftime("%Y-%m-%d"),
                    "text": snippet(text or "", term, 80),
                })
        for garden, page, count, content in db.execute(
            "select garden_name, page_title, count(*), max(content) from semantic_chunks where content like ? group by garden_name, page_title order by 3 desc limit 4", (pattern,)):
            found["garden_notes"].append({"garden": garden, "page": page, "chunks": count, "text": snippet(content, term)})
        for garden, page in db.execute(
            "select distinct u.garden_slug, s.page_title from page_understanding u join semantic_chunks s on s.page_slug = u.page_slug "
            "where u.understood = 1 and s.content like ? limit 3", (pattern,)):
            found["understood_pages"].append({"garden": garden, "page": page})
        for (value,) in db.execute(
            "select value from text_highlights where storage_key like 'breadboard:garden-highlight-answers%' and value like ? limit 3", (pattern,)):
            try:
                found["highlight_questions"].append({"question": json.loads(value).get("question", "")[:160]})
            except Exception:
                pass
        for started, app, window, text in db.execute(
            "select started_at, app, window, text from activity_memory_segments where text like ? order by id desc limit 2", (pattern,)):
            found["screen_activity"].append({"date": started[:16], "app": app, "window": (window or "")[:60], "text": snippet(text, term, 60)})
    return {key: value for key, value in found.items() if value}


MOVES = {"known": "use directly", "seen": "remind in a clause", "new": "teach"}
# Having met an idea is not having it: v5 explains SEEN ideas again in a sentence.
MOVES_V5 = {"known": "use directly", "seen": "explain again in one everyday sentence", "new": "teach"}


HOW = {
    "v3": "How to use it: climb the rungs in order. Teach every NEW rung (what it is in everyday words, what it is for, one concrete detail, then its name), "
          "remind the reader of every SEEN rung in a clause, and use KNOWN rungs directly without explaining them. Small rungs can share a paragraph, "
          "but never skip a NEW rung, and never use a word from a later rung before its rung. Each NEW rung gets at least a sentence or two of its own that answers its question in everyday words, in order.",
    "v4": "How to use it: climb the rungs in order. Teach every NEW rung the conclusion depends on (what it is in everyday words, what it is for, one concrete detail, then its name), "
          "remind the reader of every SEEN rung in a clause, and use KNOWN rungs directly without explaining them. Never use a word from a later rung before its rung. "
          "The rungs are a checklist, not paragraphs: a small rung can be a clause inside the running example. If teaching a rung would need another character "
          "or a detour out of the example, fold it in more simply, or leave it out when it isn't load-bearing. Clarity comes before completeness.",
    "v5": "How to use it: climb the rungs in order. Teach every NEW rung (what it is in everyday words, what it is for, one concrete detail, then its name). "
          "For every SEEN rung, say again in one everyday sentence what the idea is: having met an idea is not the same as having it. "
          "Use KNOWN rungs directly without explaining them. Never use a word from a later rung before its rung. "
          "The rungs are a checklist, not paragraphs: a small rung can be a clause inside the running example. Leave out only rungs the conclusion does not depend on.",
}
HOW["v6"] = HOW["v7"] = HOW["v8"] = HOW["v5"]
# v8's writer still wrote "the extra amount is <term>": the naming has to sit beside the rungs.
HOW["v9"] = (HOW["v5"]
             .replace("one concrete detail, then its name)", 'one concrete detail, then hand over its name as a name: "this is called ...", "we call this ...")')
             .replace("what the idea is: having met", "what the idea is and hand over its name the same way: having met"))
assert HOW["v9"] != HOW["v5"] and HOW["v9"].count("hand over its name") == 2
MOVES_V9 = {"known": "use directly", "seen": "explain again in one everyday sentence, then name it", "new": "teach, then name it"}
MOVES_V10 = {"known": "use directly", "seen": "explain again in one everyday sentence, then name it",
             "new": "teach it from a concrete case, then name it"}
HOW["v10"] = HOW["v9"].replace(
    "Teach every NEW rung (",
    "Teach every NEW rung, and every load-bearing SEEN rung, from a concrete case: show it happening with numbers or things the reader can picture before you say it in general (") + (
    " The meaning in brackets after each rung is for you, not wording to copy: it is often compressed, and"
    " a compressed sentence makes the reader accept ideas they were never shown. One new idea per sentence.")
HOW["v10"] = HOW["v10"].replace("For every SEEN rung, say again", "For every other SEEN rung, say again")
assert "load-bearing SEEN" in HOW["v10"] and "every other SEEN" in HOW["v10"]
MOVES_V11 = dict(MOVES_V10, known="use directly, never teach it again; if the evidence shows where they use it, you may connect to that in a few words")
HOW["v11"] = HOW["v10"].replace(
    "Use KNOWN rungs directly without explaining them.",
    "Use KNOWN rungs directly without explaining them: teaching a reader what they already know slows them down and reads as talking down.")
assert HOW["v11"] != HOW["v10"]
MOVES_V12 = dict(MOVES_V11, seen="explain again in one everyday sentence, then name it if it is a term",
                 new="teach it from a concrete case, then name it if it is a term")
MOVES_V13 = MOVES_V12
HOW["v12"] = HOW["v11"] + " Hand over a name only for a term the reader will meet again; a way of reasoning or measuring is shown and used, not named."
HOW["v13"] = HOW["v12"]
HOW["v14"] = HOW["v13"] + (" The thing the question names is taught and named in the answer unless the reader's own messages use it,"
                            " even when every rung under it is KNOWN: build it from its rungs in the example, then hand over its name.")
MOVES_V14 = MOVES_V13


def ledger_text(plan: dict, judged: dict, how: str = "v4") -> str:
    rungs = plan.get("ladder") or plan.get("ideas") or []
    judged_rungs = judged.get("rungs") or judged.get("ideas") or []
    lines = [
        "# reader_ledger",
        "Breadboard's estimate of what this reader already has for this question, built from their own messages, Bread's earlier answers to them, "
        "their Garden notes, reading time on pages, PDFs and websites, pages they marked understood, questions on highlights and recent screen activity. "
        "It is evidence, not certainty. Assuming knowledge the reader lacks loses them, so when unsure, remind or teach.",
        HOW[how],
        f"Good starting point for this reader: {judged.get('start', '')}",
    ]
    cast = [entry for entry in plan.get("cast") or [] if isinstance(entry, dict)]
    whys = [entry for entry in plan.get("why_questions") or [] if isinstance(entry, dict)]
    sides = [entry for entry in plan.get("sides") or [] if isinstance(entry, dict)]
    if how in ("v9", "v10", "v11", "v12", "v13", "v14") and (plan.get("driver") or whys or sides):
        lines.append("The whole picture. Build the answer on what makes the result happen, so that each step follows from it and the reader could predict the result.")
        if plan.get("driver"):
            lines.append(f"What makes the result happen: {plan['driver']}")
        if sides:
            lines.append("Every side the result depends on, and how it looks from there (for a chooser, show what each option gets them; leave out anything that does not change the result):" if how in ("v13", "v14")
                         else "Every side that takes part, and how it looks from there (show each one; for a chooser, show what each option gets them):")
            for entry in sides:
                options, response = entry.get("options") or "", entry.get("response") or ""
                lines.append(f"- {entry.get('side', '')}: {entry.get('view', '')}"
                             f"{f' Options: {options}' if options else ''}{f' What acts on it: {response}' if response else ''}")
        fit = plan.get("fit")
        if isinstance(fit, list) and fit:
            lines.append("Why the result is where every side ends up (make this clear for each side):")
            lines.extend(f"- {entry.get('side', '')}: {entry.get('why', '')}" for entry in fit if isinstance(entry, dict))
        elif fit:
            lines.append(f"How the sides fit together: {fit}")
        if whys:
            lines.append("Questions and doubts the reader will have, with their answers:")
            lines.extend(f"- {entry.get('question', '')} {entry.get('answer', '')}" for entry in whys)
    if how in ("v6", "v7", "v8") and (plan.get("driver") or whys or sides):
        lines.append("The whole picture. Build the answer on what makes the result happen, so that each step follows from it and the reader could predict the result.")
        if plan.get("driver"):
            lines.append(f"What makes the result happen: {plan['driver']}")
        if sides:
            lines.append("Every side that takes part, and how it looks from there (show each one):")
            lines.extend(f"- {entry.get('side', '')}: {entry.get('view', '')}" for entry in sides)
        if plan.get("fit"):
            lines.append(f"How the sides fit together: {plan['fit']}")
        if whys:
            lines.append("Questions the reader will ask about the situation, with their answers:")
            lines.extend(f"- {entry.get('question', '')} {entry.get('answer', '')}" for entry in whys)
    example = [entry for entry in plan.get("example") or [] if isinstance(entry, dict)]
    if how in ("v8", "v9", "v10", "v11", "v12", "v13", "v14") and example:
        lines.append("The worked example, built so that it hangs together. Tell it in this order and keep every reason"
                     f"{', including what each option gets the chooser' if how in ('v9', 'v10', 'v11', 'v12', 'v13', 'v14') else ''}; change it only to make it clearer:")
        lines.extend(f"{number}. {entry.get('step', '')} Why: {entry.get('why', '')} Numbers: {entry.get('numbers', '') or 'none'}"
                     for number, entry in enumerate(example, 1))
    if how == "v5" and (cast or whys or plan.get("inevitable")):
        lines.append("The whole picture. Build the story from it: every action in the story gets its reason, and the reader should be able to predict the result.")
        for entry in cast:
            lines.append(f"- {entry.get('who', '')}: {entry.get('wants_or_does', '')}. Could instead: {entry.get('could_instead', '')}. "
                         f"Gains or gives up: {entry.get('gains_or_gives_up', '')}")
        if whys:
            lines.append("Questions the reader will ask about the situation, with their answers:")
            lines.extend(f"- {entry.get('question', '')} {entry.get('answer', '')}" for entry in whys)
        if plan.get("inevitable"):
            lines.append(f"Why it has to come out this way: {plan['inevitable']}")
    lines.append("Rungs:")
    moves = MOVES_V14 if how == "v14" else MOVES_V13 if how == "v13" else MOVES_V12 if how == "v12" else MOVES_V11 if how == "v11" else MOVES_V10 if how == "v10" else MOVES_V9 if how == "v9" else MOVES_V5 if how in ("v5", "v6", "v7", "v8") else MOVES
    for number, rung in enumerate(rungs, 1):
        verdict = judged_rungs[number - 1] if number - 1 < len(judged_rungs) else {}
        status = str(verdict.get("status", "new")).lower()
        status = status if status in moves else "new"
        move = moves[status]
        if how in ("v10", "v11", "v12", "v13", "v14") and status == "seen" and rung.get("load_bearing"):
            move = "load-bearing, so " + moves["new"]
        sense = rung.get("sense", "")
        question = rung.get("question", "")
        lines.append(f"{number}. [{status.upper()}: {move}] {rung.get('idea')}{f' ({sense})' if sense else ''}."
                     f"{f' Reader asks: {question}' if question else ''} Evidence: {verdict.get('reason', 'none found')}")
    return "\n".join(lines)


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--testset", required=True)
    parser.add_argument("--base-url", default="")
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--how", default="v14", choices=sorted(HOW), help="which 'How to use it' text the ledger carries")
    parser.add_argument("--plan", default="v14", choices=sorted(PLANS), help="which planning prompt a new plan uses")
    parser.add_argument("--plan-effort", default="high", help="reasoning effort for the planning call")
    parser.add_argument("--rejudge", action="store_true", help="keep each turn's stored plan; gather the evidence and judge again")
    parser.add_argument("--render-only", action="store_true", help="no model calls: rewrite ledgerText from the stored plan and verdicts")
    args = parser.parse_args()
    if not args.render_only and not args.base_url:
        parser.error("--base-url is required unless --render-only")

    path = HERE / ".data" / args.testset
    turns = json.loads(path.read_text(encoding="utf-8"))
    db = sqlite3.connect(f"file:{DATA / 'database' / 'brain.db'}?mode=ro", uri=True)
    gardens = {gid: name for gid, name in db.execute("select id, name from clusters")}
    for turn in turns:
        if args.render_only:
            turn["ledgerText"] = ledger_text(turn["ledger"]["plan"], turn["ledger"]["judged"], args.how)
            print(turn["ledgerText"])
            print()
            continue
        run = db.execute("select dispatch_json from hermes_runs where id = ?", (turn["runId"],)).fetchone()
        client_id = json.loads(run[0]).get("clientMessageId") if run else None
        row = db.execute("select conversation_id from conversation_messages where client_message_id = ? limit 1", (client_id,)).fetchone() if client_id else None
        conversation_id = row[0] if row else -1
        owner = db.execute("select user_id from conversations where id = ?", (conversation_id,)).fetchone()
        user_id = owner[0] if owner else 1
        history = [m for m in turn["messages"][: turn["userIndex"]] if m["role"] in ("user", "assistant") and not m.get("tool_calls")]
        history_text = " | ".join(f"{m['role']}: {m['content'][:300]}" for m in history[-6:]) or "(nothing; this is the first message)"

        plan = turn["ledger"]["plan"] if args.rejudge and turn.get("ledger") else call(args.base_url, args.model, "You plan explanations for one student. Reply with JSON only.",
                    PLANS[args.plan].format(question=turn["question"], history=history_text), f"reader-ledger-plan-{turn['id']}",
                    args.plan_effort)
        evidence = [{"rung": number, "idea": rung.get("idea"), "sense": rung.get("sense"), "load_bearing": rung.get("load_bearing", False),
                     "evidence": gather(db, rung, conversation_id, gardens, user_id) or "nothing found"}
                    for number, rung in enumerate(plan.get("ladder") or plan.get("ideas") or [], 1)]
        judged = call(args.base_url, args.model, "You estimate what one reader knows. Reply with JSON only.",
                      ({"v10": JUDGE_V10, "v11": JUDGE_V11, "v12": JUDGE_V11, "v13": JUDGE_V11, "v14": JUDGE_V14}.get(args.plan, JUDGE)).format(question=turn["question"], evidence=json.dumps(evidence, ensure_ascii=False, indent=1)),
                      f"reader-ledger-judge-{turn['id']}")
        turn["ledger"] = {"plan": plan, "evidence": evidence, "judged": judged}
        turn["ledgerText"] = ledger_text(plan, judged, args.how)
        print(turn["ledgerText"])
        print()
    path.write_text(json.dumps(turns, ensure_ascii=False), encoding="utf-8")
    print(f"ledger written into {path}")


if __name__ == "__main__":
    main()
