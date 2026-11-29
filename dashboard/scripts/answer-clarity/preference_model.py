"""A model of which of two answers this user prefers, fitted to their blind picks.

Model. Bradley-Terry with covariates (Bradley & Terry 1952; reviewed in
Cattelan 2012, Statistical Science 27(3); arXiv 2601.14727): each answer has a
score s(x) = w . f(x), and the probability the user picks A over B is
sigmoid(s(A) - s(B)). That is a logistic regression on the difference of the
two answers' feature vectors with no intercept, so swapping A and B flips the
prediction exactly. Fitted with an L2 penalty because there are few picks.

Features f(x). Each is a count a script can make, chosen because a study ties
it to how well a reader with limited prior knowledge follows a text:
  given_new      share of sentences that start from something already said
                 (given-new contract, Clark & Haviland 1977; referential
                 cohesion in Coh-Metrix, Graesser, McNamara, Louwerse & Cai 2004)
  causal         causal connectives per sentence (causal cohesion, Coh-Metrix;
                 principled revision, Britton & Gulgoz 1991)
  defined        share of introduced terms explained where they first appear
                 (low-knowledge readers need the gaps filled: McNamara, Kintsch,
                 Songer & Kintsch 1996)
  new_terms      new technical terms per 100 words (intrinsic load, Sweller)
  concrete       worked numbers and "for example / suppose / imagine" cues per
                 100 words (worked-example effect, Sweller & Cooper 1985)
  need           the answer raises the question or problem before resolving it
                 (Schwartz & Bransford 1998, "A Time for Telling")
  narration      phrases that describe a source instead of teaching its content
                 (the user's own repeated request: "standalone teaching section")
  negation       negations per 100 words (processing cost of negation, Kaup,
                 Ludtke & Zwaan 2006)
  lists          share of lines that are list items
  length_fit     how far the length is from what the question calls for: an
                 explanation question ("why", "how") calls for more, a narrow one
                 (a definition, a rule, "prove it") for less. Redundant detail
                 costs readers who do not need it (expertise reversal, Kalyuga,
                 Ayres, Chandler & Sweller 2003); Grice's maxim of quantity.
  verdict        opens with the verdict when the question asks for one

Honesty check. Leave-one-out: fit on all picks but one, predict the one left
out, repeat. That accuracy, not the fit on the training picks, is what the
model can be trusted for.

  python preference_model.py fit            # fit, report, save .data/preference-model.json
  python preference_model.py score <run.json> <testset.json> [<baseline run.json>]
"""
import json
import math
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / ".data"

FEATURES = ["given_new", "causal", "defined", "new_terms", "concrete", "need", "narration", "negation", "lists", "length_fit", "verdict"]

STOP = set("""a an the and or but if then so because of to in on at by for with from as is are was were be been being it its this that these
those there here which who whom whose what when where why how not no nor do does did done can could should would may might must will shall
have has had having you your we our us they them their i me my he she his her him also just only very more most less than into over under
about between through each every any some all both one two three other another such same own up down out off again further once than too""".split())

CAUSAL = re.compile(r"\b(because|so|therefore|thus|hence|which means|that means|this means|that is why|that's why|as a result|since|consequently)\b", re.I)
CONCRETE = re.compile(r"\b(for example|for instance|e\.g\.|suppose|imagine|say|take|consider|picture)\b", re.I)
NARRATION = re.compile(r"\b(the (slide|slides|lecture|page|note|notes|source|text|excerpt|passage|book|document|transcript) (says|say|states|state|shows|show|mentions|mention|describes|describe|explains|explain|uses|use|defines|define|writes|write)|in your (notes|slides)|according to (the|your)|as (the|your) (slide|notes|page) (says|puts))", re.I)
NEGATION = re.compile(r"\b(not|n't|never|no|neither|nor|without)\b", re.I)
NEED = re.compile(r"\?|\b(to see why|the question is|the problem is|we need|what is missing|so how do|how can we|why would|what if)\b", re.I)
VERDICT = re.compile(r"^[\s>*_]*(yes|no|yep|correct|exactly|right|not quite|almost|partly|you['’]re (right|correct|close)|you are (right|correct))\b", re.I)
VERDICT_Q = re.compile(r"\b(am i right|is (it|this|that) (right|correct|true)|right\?|correct\?|^so )", re.I)
EXPLAIN_Q = re.compile(r"\b(why|how (do|does|did|is|are|can|come)|explain|derive|motivat|intuiti|dont understand|don't understand|i dont get|what does .* mean|introduce)\b", re.I)
NARROW_Q = re.compile(r"\b(prove|what is the (minimum|maximum|name|value)|is there a rule|difference between|how is .* different|what are the names|keep it short|in short|one or two sentences|a few sentences)\b", re.I)
DEFINE_CUE = re.compile(r"\b(is|are|means|called|i\.e\.|that is|which is|namely|stands for|refers to|measures|describes)\b|[(:,]")


def strip_markup(text):
    text = re.sub(r"```[\s\S]*?```", " ", text)
    text = re.sub(r"\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]", " EQUATION ", text)
    text = re.sub(r"\]\([^)]*\)", "]", text)
    return text


def sentences(text):
    flat = re.sub(r"\s+", " ", strip_markup(text))
    return [s.strip() for s in re.split(r"(?<=[.!?])\s+(?=[A-Z\\(\[*\"'$])", flat) if len(s.split()) >= 3]


def content_words(text):
    return [w for w in re.findall(r"[a-z][a-z'-]{2,}", text.lower()) if w not in STOP]


def terms(text):
    """Technical-looking tokens: math symbols, acronyms, bolded or italicised terms."""
    found = set(re.findall(r"\\\((.{1,25}?)\\\)|\$([^$\n]{1,25})\$", text))
    out = {(a or b).strip() for a, b in found}
    out |= set(re.findall(r"\b[A-Z]{2,6}\b", text))
    out |= {m.lower() for m in re.findall(r"\*\*([^*\n]{2,40})\*\*|\*([^*\n]{2,40})\*", text) for m in m if m}
    return {t for t in out if t}


def features(answer, question, context=""):
    prose = strip_markup(answer)
    words = max(1, len(prose.split()))
    sents = sentences(answer) or [prose]
    known = set(content_words(question + " " + context))

    seen = set(known)
    given = 0
    for sentence in sents:
        opening = content_words(" ".join(sentence.split()[:9]))
        if opening and any(word in seen for word in opening):
            given += 1
        seen |= set(content_words(sentence))

    context_text = question + " " + context
    introduced = [t for t in terms(answer) if t not in context_text and t.lower() not in context_text.lower()]
    defined = 0
    for term in introduced:
        at = answer.find(term)
        window = answer[at + len(term): at + len(term) + 90] if at >= 0 else ""
        before = answer[max(0, at - 60): at] if at >= 0 else ""
        if DEFINE_CUE.search(window[:60]) or re.search(r"\b(called|the|a|an|its|their)\s[\w\s-]{0,30}$", before):
            defined += 1

    lines = [line for line in answer.split("\n") if line.strip()]
    list_lines = [line for line in lines if re.match(r"\s*([-*•]|\d+[.)])\s", line)]

    explain = bool(EXPLAIN_Q.search(question)) and not NARROW_Q.search(question)
    target = 330 if explain else 150
    numbers = len(re.findall(r"(?<![\w.])\d+(?:\.\d+)?(?![\w.])", prose))
    return {
        "given_new": given / len(sents),
        "causal": len(CAUSAL.findall(prose)) / len(sents),
        "defined": defined / len(introduced) if introduced else 1.0,
        "new_terms": 100 * len(introduced) / words,
        "concrete": 100 * (len(CONCRETE.findall(prose)) + 0.25 * numbers) / words,
        "need": 1.0 if NEED.search(" ".join(sents[: max(2, len(sents) // 2)])) else 0.0,
        "narration": 100 * len(NARRATION.findall(prose)) / words,
        "negation": 100 * len(NEGATION.findall(prose)) / words,
        "lists": len(list_lines) / max(1, len(lines)),
        "length_fit": -abs(math.log(words / target)),
        "verdict": (1.0 if VERDICT.match(answer) else 0.0) if VERDICT_Q.search(question) else 0.0,
    }


def load_pairs():
    """Every decisive blind pick: (question, context, preferred answer, other answer, source)."""
    picks = json.loads((DATA / "picks.json").read_text(encoding="utf-8"))
    contexts = {}
    for name in ("testset.json", "explain.json"):
        path = DATA / name
        if path.exists():
            for turn in json.loads(path.read_text(encoding="utf-8")):
                key = re.sub(r"\s+", " ", turn["question"])[:80]
                contexts[key] = " ".join(m["content"][:4000] for m in turn["messages"] if m["role"] in ("user", "assistant"))[:20000]
    pairs = []
    for read, chosen in picks.items():
        md = (DATA / f"{read}.md").read_text(encoding="utf-8")
        for index, part in enumerate(md.split("\n---\n")[1:], start=1):
            pick = chosen.get(str(index))
            if pick not in ("A", "B"):
                continue
            question = re.search(r"^## \d+\. (.*)$", part, re.M).group(1)
            a = part.split("### Answer A", 1)[1].split("### Answer B", 1)[0].strip()
            b = part.split("### Answer B", 1)[1].strip()
            context = contexts.get(re.sub(r"\s+", " ", question)[:80], "")
            pairs.append((question, context, a if pick == "A" else b, b if pick == "A" else a, f"{read}#{index}"))
    return pairs


def standardise(rows):
    means, scales = {}, {}
    for name in FEATURES:
        values = [row[name] for row in rows]
        mean = sum(values) / len(values)
        var = sum((v - mean) ** 2 for v in values) / len(values)
        means[name], scales[name] = mean, math.sqrt(var) or 1.0
    return means, scales


def fit(diffs, penalty=1.0, steps=4000, rate=0.05):
    """L2-penalised logistic regression, no intercept; every row is 'preferred minus other', label 1."""
    weights = [0.0] * len(FEATURES)
    for _ in range(steps):
        grad = [penalty * w for w in weights]
        for diff in diffs:
            z = sum(w * d for w, d in zip(weights, diff))
            p = 1 / (1 + math.exp(-max(-30, min(30, z))))
            for i, d in enumerate(diff):
                grad[i] -= (1 - p) * d
        weights = [w - rate * g / len(diffs) for w, g in zip(weights, grad)]
    return weights


def to_vector(feats, means, scales):
    return [(feats[name] - means[name]) / scales[name] for name in FEATURES]


def probability(weights, vec_a, vec_b):
    z = sum(w * (a - b) for w, a, b in zip(weights, vec_a, vec_b))
    return 1 / (1 + math.exp(-max(-30, min(30, z))))


def main_fit():
    pairs = load_pairs()
    feats = [(features(win, q, c), features(lose, q, c)) for q, c, win, lose, _ in pairs]
    means, scales = standardise([f for pair in feats for f in pair])
    vectors = [(to_vector(w, means, scales), to_vector(l, means, scales)) for w, l in feats]
    diffs = [[a - b for a, b in zip(w, l)] for w, l in vectors]

    best = None
    for penalty in (0.3, 1.0, 3.0, 10.0):
        correct, loss = 0, 0.0
        for held in range(len(diffs)):
            weights = fit(diffs[:held] + diffs[held + 1:], penalty)
            p = probability(weights, *vectors[held])
            correct += p > 0.5
            loss -= math.log(max(p, 1e-9))
        print(f"penalty {penalty:>4}: leave-one-out {correct}/{len(diffs)} correct, log-loss {loss / len(diffs):.3f}")
        if best is None or loss < best[0]:
            best = (loss, penalty, correct)
    _, penalty, correct = best
    weights = fit(diffs, penalty)
    train = sum(probability(weights, *v) > 0.5 for v in vectors)
    print(f"\n{len(pairs)} decisive picks. Chosen penalty {penalty}: fits {train}/{len(pairs)} of them; "
          f"predicts {correct}/{len(pairs)} when each is held out (chance = {len(pairs) // 2}).")
    print("\nWhat a one-standard-deviation increase in each property does to the score (positive = you prefer more of it):")
    for name, weight in sorted(zip(FEATURES, weights), key=lambda item: -abs(item[1])):
        print(f"  {name:11s} {weight:+.2f}")
    wrong = [(pairs[i][4], pairs[i][0][:70], round(probability(weights, *vectors[i]), 2)) for i in range(len(pairs)) if probability(weights, *vectors[i]) <= 0.5]
    if wrong:
        print("\nPicks the fitted model still gets wrong:")
        for item in wrong:
            print("  ", item)
    (DATA / "preference-model.json").write_text(json.dumps({"features": FEATURES, "weights": weights, "means": means, "scales": scales, "penalty": penalty,
                                                             "pairs": len(pairs), "leaveOneOut": correct}, indent=1), encoding="utf-8")


def main_score(run_file, testset_file, baseline_file=None):
    model = json.loads((DATA / "preference-model.json").read_text(encoding="utf-8"))
    run = json.loads(Path(run_file).read_text(encoding="utf-8"))
    base = json.loads(Path(baseline_file).read_text(encoding="utf-8")) if baseline_file else None
    turns = json.loads(Path(testset_file).read_text(encoding="utf-8"))
    rows = []
    for turn in turns:
        if turn["id"] not in run or (base is not None and turn["id"] not in base):
            continue
        context = " ".join(m["content"][:4000] for m in turn["messages"] if m["role"] in ("user", "assistant"))[:20000]
        vec = to_vector(features(run[turn["id"]]["answer"], turn["question"], context), model["means"], model["scales"])
        if base is None:
            rows.append((sum(w * v for w, v in zip(model["weights"], vec)), turn["question"][:70]))
        else:
            other = to_vector(features(base[turn["id"]]["answer"], turn["question"], context), model["means"], model["scales"])
            rows.append((probability(model["weights"], vec, other), turn["question"][:70]))
    rows.sort()
    for value, question in rows:
        print(f"  {value:6.2f}  {question}")
    if base is not None:
        wins = sum(value > 0.5 for value, _ in rows)
        print(f"predicted preferred over baseline in {wins}/{len(rows)} turns; lowest probability {rows[0][0]:.2f}")


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "score":
        main_score(*sys.argv[2:5])
    else:
        main_fit()
