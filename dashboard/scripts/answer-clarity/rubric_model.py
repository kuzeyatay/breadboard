"""Preference model, second form: Bradley-Terry on judged dimensions.

Counting surface properties did not predict the user's picks (17 of 31 held
out, chance). Here a judge model compares the two answers of a pair on ten
named dimensions, each from the comprehension literature or from the user's
own instructions, and the Bradley-Terry / logistic model is fitted on those
ten comparison scores. Position bias is cancelled by judging each pair in both
orders and averaging.

Dimensions (score from -2 = first answer much worse to +2 = much better):
  scope         answers exactly what was asked, no more and no less
                (Grice 1975, maxims of quantity and relation)
  prerequisites every term, symbol and quantity this reader has not met is
                explained before it is relied on (McNamara, Kintsch, Songer &
                Kintsch 1996: low-knowledge readers need the gaps filled)
  steps         no inferential step is left for the reader to supply
                (Britton & Gulgoz 1991, principled revision)
  need          the reader sees why the idea or step is needed before it
                arrives (Schwartz & Bransford 1998, "A Time for Telling")
  concrete      a concrete case with real numbers or objects, mapped onto the
                idea (worked-example effect, Sweller & Cooper 1985)
  flow          each sentence builds on the one before; one line of thought
                (given-new contract, Clark & Haviland 1977; Coh-Metrix cohesion)
  standalone    teaches the content itself instead of describing a source
                (the user's repeated request)
  economy       free of material the reader does not need for this question
                (coherence principle, Mayer; expertise reversal, Kalyuga 2003)
  rigour        precise and correct; claims carry their conditions
  directness    the first sentence already answers or frames the answer

  python rubric_model.py judge --base-url http://127.0.0.1:<port>/v1   # judge every picked pair (cached)
  python rubric_model.py fit                                            # fit + leave-one-out
  python rubric_model.py predict --base-url ... <new run.json> <baseline run.json> <testset.json>
"""
import concurrent.futures
import json
import math
import re
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / ".data"
sys.path.insert(0, str(HERE))
from preference_model import load_pairs  # noqa: E402

DIMENSIONS = ["scope", "prerequisites", "steps", "need", "concrete", "flow", "standalone", "economy", "rigour", "directness"]
JUDGE = "cliproxy/claude-sonnet-5-5"

SYSTEM = """You compare two answers to one student message, dimension by dimension. What the student knows is exactly what their own messages show, plus what the assistant already explained earlier in the conversation.

For each dimension give an integer from -2 to 2: positive means ANSWER 1 is better on that dimension, negative means ANSWER 2 is better, 0 means no real difference. Judge each dimension on its own; do not let one dimension colour another.

- scope: answers exactly what was asked, no more and no less.
- prerequisites: every term, symbol and quantity this student has not met is explained before the answer relies on it.
- steps: no step of the reasoning is left for the student to work out alone.
- need: the student sees why an idea or step is needed before it arrives.
- concrete: uses a concrete case with real numbers or objects and maps it onto the idea.
- flow: each sentence builds on the one before; one line of thought.
- standalone: teaches the content itself instead of describing or pointing at a source.
- economy: free of material this student does not need for this question.
- rigour: precise and correct; claims carry their conditions.
- directness: the first sentence already answers the question or frames the answer.

Return only JSON: {"scope":0,"prerequisites":0,"steps":0,"need":0,"concrete":0,"flow":0,"standalone":0,"economy":0,"rigour":0,"directness":0}"""


def ask(base_url, user):
    body = json.dumps({
        "model": JUDGE, "stream": False, "reasoning_effort": "low", "tool_choice": "none",
        "tools": [{"type": "function", "function": {"name": "noop", "description": "Never call.", "parameters": {"type": "object", "properties": {}}}}],
        "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": user}],
    }).encode("utf-8")
    for _ in range(3):
        try:
            request = urllib.request.Request(f"{base_url}/chat/completions", data=body,
                                             headers={"Content-Type": "application/json", "Authorization": "Bearer local", "X-Breadboard-Origin": "answer-clarity-judge"})
            with urllib.request.urlopen(request, timeout=300) as response:
                text = json.loads(response.read())["choices"][0]["message"]["content"]
            parsed = json.loads(text[text.index("{"): text.rindex("}") + 1])
            return [max(-2, min(2, int(parsed.get(name, 0)))) for name in DIMENSIONS]
        except Exception:  # noqa: BLE001 - retried, then reported as missing
            continue
    return None


def compare(base_url, question, context, first, second):
    """Dimension scores for `first` against `second`, averaged over both orders."""
    head = (f"Earlier in the conversation:\n{context[-6000:]}\n\n" if context else "") + f"The student's message:\n{question}\n\n"
    forward = ask(base_url, f"{head}ANSWER 1:\n{first}\n\nANSWER 2:\n{second}")
    backward = ask(base_url, f"{head}ANSWER 1:\n{second}\n\nANSWER 2:\n{first}")
    if forward is None or backward is None:
        return None
    return [(f - b) / 2 for f, b in zip(forward, backward)]


def fit(rows, penalty, steps=3000, rate=0.1):
    weights = [0.0] * len(DIMENSIONS)
    for _ in range(steps):
        grad = [penalty * w for w in weights]
        for row in rows:
            z = sum(w * d for w, d in zip(weights, row))
            p = 1 / (1 + math.exp(-max(-30, min(30, z))))
            for i, d in enumerate(row):
                grad[i] -= (1 - p) * d
        weights = [w - rate * g / len(rows) for w, g in zip(weights, grad)]
    return weights


def prob(weights, row):
    z = sum(w * d for w, d in zip(weights, row))
    return 1 / (1 + math.exp(-max(-30, min(30, z))))


def flag(name, default=None):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


def main_judge():
    base_url = flag("--base-url")
    cache_file = DATA / "rubric-judgements.json"
    cache = json.loads(cache_file.read_text(encoding="utf-8")) if cache_file.exists() else {}
    pairs = [pair for pair in load_pairs() if pair[4] not in cache]

    def work(pair):
        question, context, preferred, other, source = pair
        return source, compare(base_url, question, context, preferred, other)

    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for source, scores in pool.map(work, pairs):
            if scores is not None:
                cache[source] = scores  # always "preferred minus other"
                cache_file.write_text(json.dumps(cache), encoding="utf-8")
            print(source, scores)
    print(f"{len(cache)} pairs judged")


def main_fit():
    cache = json.loads((DATA / "rubric-judgements.json").read_text(encoding="utf-8"))
    names = sorted(cache)
    rows = [cache[name] for name in names]
    print(f"{len(rows)} picks. Mean judged advantage of the answer you picked, per dimension (-2..2):")
    for i, name in enumerate(DIMENSIONS):
        values = [row[i] for row in rows]
        print(f"  {name:13s} {sum(values) / len(values):+.2f}   you picked the better one on this dimension in {sum(v > 0 for v in values)}, the worse one in {sum(v < 0 for v in values)}")
    best = None
    for penalty in (0.03, 0.1, 0.3, 1.0, 3.0):
        correct, loss = 0, 0.0
        for held in range(len(rows)):
            weights = fit(rows[:held] + rows[held + 1:], penalty)
            p = prob(weights, rows[held])
            correct += p > 0.5
            loss -= math.log(max(p, 1e-9))
        print(f"penalty {penalty:>5}: leave-one-out {correct}/{len(rows)} correct, log-loss {loss / len(rows):.3f}")
        if best is None or loss < best[0]:
            best = (loss, penalty, correct)
    _, penalty, correct = best
    weights = fit(rows, penalty)
    print(f"\nChosen penalty {penalty}: fits {sum(prob(weights, r) > 0.5 for r in rows)}/{len(rows)}; "
          f"predicts {correct}/{len(rows)} held out (chance = {len(rows) // 2}).")
    print("Weights (how much one point of judged advantage on a dimension moves your choice):")
    for name, weight in sorted(zip(DIMENSIONS, weights), key=lambda item: -abs(item[1])):
        print(f"  {name:13s} {weight:+.2f}")
    wrong = [(name, round(prob(weights, cache[name]), 2)) for name in names if prob(weights, cache[name]) <= 0.5]
    print("Still mispredicted:", wrong)
    (DATA / "rubric-model.json").write_text(json.dumps({"dimensions": DIMENSIONS, "weights": weights, "penalty": penalty,
                                                         "pairs": len(rows), "leaveOneOut": correct, "judge": JUDGE}, indent=1), encoding="utf-8")


def main_predict():
    base_url = flag("--base-url")
    positional = [a for a in sys.argv[2:] if not a.startswith("--") and a != base_url]
    new_file, base_file, testset_file = positional[:3]
    model = json.loads((DATA / "rubric-model.json").read_text(encoding="utf-8"))
    new = json.loads(Path(new_file).read_text(encoding="utf-8"))
    base = json.loads(Path(base_file).read_text(encoding="utf-8"))
    turns = [t for t in json.loads(Path(testset_file).read_text(encoding="utf-8")) if t["id"] in new and t["id"] in base]

    def work(turn):
        context = " ".join(m["content"][:3000] for m in turn["messages"] if m["role"] in ("user", "assistant"))
        scores = compare(base_url, turn["question"], context, new[turn["id"]]["answer"], base[turn["id"]]["answer"])
        return turn, scores

    results = []
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for turn, scores in pool.map(work, turns):
            if scores is not None:
                results.append((prob(model["weights"], scores), turn["question"][:70].replace("\n", " "), scores))
    results.sort()
    for p, question, scores in results:
        weakest = sorted(zip(scores, DIMENSIONS))[:2]
        print(f"  {p:.2f}  {question:70s}  weakest: {', '.join(f'{n} {s:+.1f}' for s, n in weakest)}")
    wins = sum(p > 0.5 for p, _, _ in results)
    print(f"predicted preferred over baseline in {wins}/{len(results)}; lowest probability {results[0][0]:.2f}")


if __name__ == "__main__":
    {"judge": main_judge, "fit": main_fit, "predict": main_predict}[sys.argv[1]]()
