"""The check behind the agent's humanize loop.

Since 2026-12-02 Breadboard has no local rewriting model. The agent writes the
rewrite itself; this module tells it, paragraph by paragraph, how the rewrite
reads to the local AI-text detector and what it may have broken. The /humanize
skill loops on it: rewrite, check, rewrite harder only the paragraphs that
still read machine-written, fix every changed fact, stop after a few rounds.

Two kinds of output, deliberately different in force:

* ``fact`` and ``style`` flags are things to fix. A number, date, name or
  quotation that went missing or appeared from nowhere, a changed rating, an
  added em dash or hype word. The agent fixes them or keeps the original
  wording for that sentence.
* ``meaning`` and ``review`` flags are things to look at. The negation and
  hedge proxies are lexical: "that isn't a reason to stop watching costs" adds
  a "not" and keeps the meaning. The agent reads the sentence and decides;
  these are not vetoes.

Unlike the old engine's gate, the response names the values involved ("missing:
World Health Organization"). It goes back to the agent that already holds both
texts, never to a log: nothing here is written down.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from .preservation import (
    _EMPHASIS_RE,
    _HEDGE_RE,
    _HYPE_RE,
    _META_OPENERS_RE,
    _RATING_RE,
    _fold_quotes,
    _invalid_unicode,
    _literal_set,
    _negations,
    _repeats_itself,
    _stutters,
    _looks_truncated_at_start,
)

#: A paragraph whose rewrite the detector still reads above this is listed for
#: another pass. 0.5 is the detector's own decision boundary.
TARGET_AI_LIKELIHOOD = 0.5

#: Agent rewrites restructure on purpose; outside this band the change is
#: worth a look (dropped content, padding), not a refusal.
REVIEW_MIN_LENGTH_RATIO = 0.5
REVIEW_MAX_LENGTH_RATIO = 2.0

_FENCE_RE = re.compile(r"^\s*(```|~~~)")
_HEADING_RE = re.compile(r"^\s*#{1,6}\s")
_TABLE_RE = re.compile(r"^\s*\|")


@dataclass
class Flag:
    severity: str  # fact | style | meaning | review | structure
    code: str
    message: str
    values: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {"severity": self.severity, "code": self.code, "message": self.message, "values": self.values}


def blocks(text: str) -> list[tuple[str, str]]:
    """Blank-line blocks, with fenced code kept whole. (kind, text)."""
    out: list[tuple[str, str]] = []
    current: list[str] = []
    in_fence = False

    def flush() -> None:
        if current:
            body = "\n".join(current).strip("\n")
            if body.strip():
                first = body.lstrip().splitlines()[0]
                if _FENCE_RE.match(first):
                    kind = "code"
                elif _HEADING_RE.match(first) and len(body.splitlines()) == 1:
                    kind = "heading"
                elif _TABLE_RE.match(first):
                    kind = "table"
                else:
                    kind = "prose"
                out.append((kind, body))
            current.clear()

    for line in text.replace("\r\n", "\n").split("\n"):
        if _FENCE_RE.match(line):
            if in_fence:
                current.append(line)
                in_fence = False
                flush()
                continue
            flush()
            in_fence = True
            current.append(line)
            continue
        if in_fence:
            current.append(line)
            continue
        if not line.strip():
            flush()
            continue
        current.append(line)
    flush()
    return out


def _values(keys: set[str]) -> list[str]:
    return sorted(key.split(":", 1)[1] if ":" in key else key for key in keys)


def literal_flags(original: str, rewrite: str) -> list[Flag]:
    flags: list[Flag] = []
    before, after = _literal_set(original), _literal_set(rewrite)
    missing, invented = before - after, after - before
    if missing:
        flags.append(Flag("fact", "literal_removed",
                          "A number, date, name, link or quotation from the original is missing.", _values(missing)))
    if invented:
        flags.append(Flag("fact", "literal_invented",
                          "The rewrite contains a number, date, name, link or quotation the original did not.",
                          _values(invented)))
    return flags


def paragraph_flags(original: str, rewrite: str) -> list[Flag]:
    """Everything worth telling the agent about one rewritten paragraph."""
    stripped = rewrite.strip()
    if not stripped:
        return [Flag("fact", "empty_rewrite", "The paragraph is empty in the rewrite.")]
    flags = literal_flags(original, stripped)

    rating_before, rating_after = _RATING_RE.findall(original), _RATING_RE.findall(stripped)
    if rating_before != rating_after:
        flags.append(Flag("fact", "rating_changed", "A rating (Low/Mid/High...) changed or moved.",
                          ["before: " + ", ".join(rating_before or ["none"]), "after: " + ", ".join(rating_after or ["none"])]))

    dashes_before = original.count("—") + original.count(" -- ")
    if stripped.count("—") + stripped.count(" -- ") > dashes_before:
        flags.append(Flag("style", "em_dash", "The rewrite adds an em dash; use a comma, colon, full stop or brackets."))
    new_hype = set(_HYPE_RE.findall(stripped.lower())) - set(_HYPE_RE.findall(original.lower()))
    if new_hype:
        flags.append(Flag("style", "hype", "The rewrite adds hype words the author did not use.", sorted(new_hype)))
    if _META_OPENERS_RE.match(stripped) and not _META_OPENERS_RE.match(original):
        flags.append(Flag("style", "meta_commentary", "The rewrite talks about the text instead of being it."))
    new_emphasis = set(_EMPHASIS_RE.findall(stripped)) - set(_EMPHASIS_RE.findall(original))
    if new_emphasis:
        flags.append(Flag("style", "new_emphasis", "The rewrite adds bold or italics the original did not have.",
                          sorted(new_emphasis)))
    if _repeats_itself(stripped) or _stutters(original, stripped):
        flags.append(Flag("style", "repeated_text", "The rewrite repeats itself."))
    if _invalid_unicode(stripped):
        flags.append(Flag("fact", "invalid_unicode", "The rewrite contains control or replacement characters."))
    if _looks_truncated_at_start(original, stripped):
        flags.append(Flag("review", "truncated_start", "The paragraph seems to start mid-word."))

    neg_before, neg_after = _negations(original), _negations(stripped)
    if neg_before != neg_after:
        changed = ["added: " + w for w in sorted(neg_after - neg_before)] + [
            "removed: " + w for w in sorted(neg_before - neg_after)]
        flags.append(Flag("meaning", "negation_changed",
                          "Negation words differ. Check the claim still points the same way "
                          "(\"fits well\" must not become \"too small\"); a rephrasing that keeps the meaning is fine.",
                          changed))
    hedges_before = _HEDGE_RE.findall(original.lower())
    hedges_after = _HEDGE_RE.findall(stripped.lower())
    if len(hedges_after) < len(hedges_before):
        dropped = sorted(set(hedges_before) - set(hedges_after)) or sorted(set(hedges_before))
        flags.append(Flag("meaning", "hedge_dropped",
                          "A hedge (could, may, likely...) is gone. Keep the original's certainty: "
                          "\"could be useful\" must not become \"is useful\".", dropped))

    ratio = len(stripped) / max(1, len(original.strip()))
    if ratio < REVIEW_MIN_LENGTH_RATIO or ratio > REVIEW_MAX_LENGTH_RATIO:
        flags.append(Flag("review", "length_changed",
                          "The paragraph is " + ("much shorter" if ratio < 1 else "much longer")
                          + " than the original; check nothing was dropped or padded.", [f"{ratio:.2f}x"]))
    return flags


def _probability(score: Any) -> float | None:
    value = getattr(score, "probability", None)
    return None if value is None else round(float(value), 4)


def check_rewrite(original: str, rewrite: str, detector: Any | None) -> dict[str, Any]:
    """Compare a rewrite with its original, paragraph by paragraph.

    ``detector`` is an AIDetector-like object (``score(texts)``) or None when
    it cannot run; flags are reported either way.
    """
    before_blocks = blocks(original)
    after_blocks = blocks(rewrite)
    aligned = len(before_blocks) == len(after_blocks)
    document_flags: list[Flag] = []

    if not aligned:
        document_flags.append(Flag("structure", "paragraphs_changed",
                                   "The rewrite has a different number of paragraphs or blocks. Keep one rewritten "
                                   "paragraph per original paragraph so each can be checked.",
                                   [f"original: {len(before_blocks)}", f"rewrite: {len(after_blocks)}"]))
        document_flags.extend(literal_flags(original, rewrite))
        dashes_before = original.count("—")
        if rewrite.count("—") > dashes_before:
            document_flags.append(Flag("style", "em_dash", "The rewrite adds an em dash."))

    if _fold_quotes(original).strip() == _fold_quotes(rewrite).strip():
        document_flags.append(Flag("review", "unchanged", "The rewrite is the same as the original."))

    # One detector call: every prose block of both versions, then both wholes.
    texts: list[str] = []
    index_of: dict[tuple[str, int], int] = {}
    for side, side_blocks in (("o", before_blocks), ("r", after_blocks)):
        for i, (kind, body) in enumerate(side_blocks):
            if kind == "prose":
                index_of[(side, i)] = len(texts)
                texts.append(body)
    texts.extend([original, rewrite])

    scores: list[Any] | None = None
    if detector is not None:
        scores = detector.score(texts)

    def score_for(side: str, i: int) -> float | None:
        if scores is None or (side, i) not in index_of:
            return None
        return _probability(scores[index_of[(side, i)]])

    paragraphs: list[dict[str, Any]] = []
    for i, (kind, body) in enumerate(after_blocks):
        flags: list[Flag] = []
        original_body = before_blocks[i][1] if aligned else None
        if aligned:
            before_kind = before_blocks[i][0]
            if kind != before_kind:
                flags.append(Flag("structure", "block_kind_changed",
                                  f"This block was {before_kind} in the original and is {kind} now."))
            elif kind in {"code", "heading", "table"} and body.strip() != original_body.strip():
                flags.append(Flag("structure", "protected_block_changed",
                                  f"Keep {kind} blocks exactly as they were."))
            elif kind == "prose":
                flags.extend(paragraph_flags(original_body, body))
        rewrite_score = score_for("r", i)
        paragraphs.append({
            "index": i,
            "kind": kind,
            "opening": " ".join(body.split()[:8]),
            "words": len(body.split()),
            "aiLikelihood": {
                "original": score_for("o", i) if aligned else None,
                "rewrite": rewrite_score,
            },
            "flags": [flag.as_dict() for flag in flags],
        })

    def needs_work(p: dict[str, Any]) -> bool:
        high = p["aiLikelihood"]["rewrite"] is not None and p["aiLikelihood"]["rewrite"] > TARGET_AI_LIKELIHOOD
        must_fix = any(f["severity"] in {"fact", "style", "structure"} for f in p["flags"])
        return high or must_fix

    revise = [p["index"] for p in paragraphs if needs_work(p)]
    review = [p["index"] for p in paragraphs if any(f["severity"] in {"meaning", "review"} for f in p["flags"])]
    blocking_document = [f for f in document_flags if f.severity in {"fact", "style", "structure"}]
    overall = {
        "original": _probability(scores[-2]) if scores else None,
        "rewrite": _probability(scores[-1]) if scores else None,
    }
    return {
        "detectorAvailable": scores is not None,
        "target": TARGET_AI_LIKELIHOOD,
        "overall": overall,
        "paragraphs": paragraphs,
        "documentFlags": [flag.as_dict() for flag in document_flags],
        "revise": revise,
        "review": review,
        "done": not revise and not blocking_document,
    }
