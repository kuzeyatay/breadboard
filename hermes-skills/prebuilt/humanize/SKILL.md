---
name: humanize
description: Rewrite a passage of the user's own prose so it reads like a person wrote it, in a loop against Breadboard's local checker (an AI-text detector plus fact and meaning checks), preserving every fact, number, date, name, URL, citation, quotation and Markdown structure, and deliver the result in the form it came in — a passage as text, a Word or Markdown file as a humanized copy of that file. Use for "humanize this", "make this sound more human", "make it read less like AI", "de-AI this paragraph", "rewrite this so it doesn't sound like ChatGPT", "this reads like a robot wrote it — fix it".
license: MIT
allowed-tools:
  - humanize_check
  - humanize_status
---

# Humanize

You write the rewrite. `humanize_check` judges it: for every paragraph it gives
the local AI-text detector's AI likelihood (0-100) and flags anything that
moved — a number, name, date, quotation, rating, hedge or negation — or any
machine-writing tell you added. You loop until the check is done. Everything
runs on this machine; the passage is never sent anywhere by the tools.

breadboard:
  category: featured
  surfaces: [dashboard_terminal, garden_chat]
  requiredTools:
    - humanize_check
    - humanize_status
  requiredArtifactKinds: []
  requiredRuntimes: []
  requiredMcpServers: []
  optionalMcpServers: []

## What this is for

Prose the user owns and wants to read better: their own draft, their own email,
a report, a paragraph Breadboard just wrote that came out flat.

It is **not** a detector-beating tool in the sense of a promise. The detector in
the loop is one local model; its number is a useful signal for prose that reads
machine-made, not evidence about authorship, and other detectors can disagree.
No rewrite makes text "undetectable". Never say or imply otherwise.

It is **not** the marks cleaner either. Invisible Unicode, C2PA manifests and
EXIF are `remove-ai-marks`, a different skill with different tools.

## The job: one turn, one finished result

Finish in the turn they asked, in the form they gave you:

- **A passage in chat** — answer with the rewritten passage.
- **A file** (a Word document, a Markdown note, an attachment) — deliver a
  humanized **copy** of that file next to the original, with the same headings,
  bold labels, lists, tables, citations, reference list, headers and footers.
  Only the body prose changes. Never overwrite the original. Read the file with
  the document or workspace tools first.

Do not end a turn with an offer to try again later.

## The loop

1. **Get the exact original.** Take it verbatim from the paste, the transcript
   or the file; never retype it from memory. If the person says "this document"
   and none is attached or in the workspace, ask for it. Long documents go a
   section at a time (each call takes up to 60,000 characters per side).

2. **Write the whole rewrite.** One rewritten paragraph per original
   paragraph, in the same order. Headings, code, tables and formulas stay
   exactly as they are. What reads as human:
   - lead with the point; cut signposting ("It is important to note that",
     "In today's fast-paced world", "plays a crucial role") and summary closers;
   - vary sentence length hard: a short sentence next to a long one;
   - change the structure, not just the words: reorder within the paragraph,
     merge two sentences, split one, turn a list of three into two or four;
   - plain, concrete words; contractions where the register allows;
   - no stacked "However," / "Furthermore," / "Moreover," openers, no
     "not only … but also", no hype the author did not write, no em dashes;
   - keep the author's register and spelling: a report stays a report, British
     stays British.

3. **Check it:** `humanize_check` with `original` and `rewrite` (the whole
   section, both sides).

4. **Revise only what the check lists.** **You are the judge** of every flag:
   - `revise` paragraphs: fix every `fact` and `style` flag — restore the exact
     value from the original (a full name stays a full name: "World Health
     Organization" must not become "WHO"), remove the em dash or hype. Where
     AI likelihood is above the target, rewrite that paragraph more deeply,
     changing its structure, not its claims.
   - `review` paragraphs: read the `meaning` flags. They are lexical hints, not
     vetoes: "that isn't a reason to stop watching costs" adds a "not" and
     keeps the meaning. Fix it only when the claim really moved. Never let a
     changed claim through: a finding that flips ("fits well" →
     "too small"), a hedge that hardens ("could" → "would", "may" → "will"), a
     rating that moves (Low / Mid / High), a dropped "not".
   - Leave paragraphs the check did not list alone.

5. **Check again** with the full updated rewrite. Stop when `done` is true, or
   after three checks. If a paragraph still scores high after the third, keep
   your best version of it as long as it has no fact flags. Never deliver an
   unresolved fact flag: put the original wording back for that sentence.

6. **Deliver** as above.

Paragraphs under about 25 words get no score; judge those by reading.

## What to say

Keep it short. Name the file you produced (or show the passage) and say in one
sentence what changed.

Do **not** quote the scores unless the person asks. If they ask, give the
`overall` before and after and say it is one local detector's opinion, not
evidence of authorship.

## What the tools return

`humanize_check` takes `original` and `rewrite` and returns:

| Field | What it is |
| --- | --- |
| `done` | True when no paragraph needs revision. |
| `next` | One sentence: what to do next. |
| `revise` | Paragraph indexes to rewrite again (fact or style flags, or AI likelihood above `target`). |
| `review` | Paragraph indexes with meaning flags to read. |
| `paragraphs` | Per paragraph: `index`, `opening` (first words), `aiLikelihood { original, rewrite }`, `flags`. |
| `flags[]` | `{ severity: fact / style / meaning / review / structure, code, message, values }` — `values` names what moved, e.g. `World Health Organization`. |
| `documentFlags` | Whole-text flags, e.g. the paragraph count changed. |
| `overall` | AI likelihood of the whole original and the whole rewrite. |
| `detector` | Which detector answered, or why it could not. |

`humanize_status` prepares the local service and says whether the checks can
run. It is optional.

## When the check cannot run

| State | What it means |
| --- | --- |
| detector downloading | The first check on a machine starts a one-time download (about 1.7 GB). Breadboard waits for it inside the `humanize_check` call (up to 10 minutes), so you get real scores; keep going, do not end the turn to say it is downloading. |
| detector failed | e.g. not enough disk space. Scores are null, `done` stays false, `next` starts with NO AI-LIKELIHOOD SCORES and `tell_the_user` says why. Fix the fact and style flags, then tell the person in one sentence that the detector did not run and why. Never present such a pass as checked. |
| `unavailable` | The local service could not be started. Retry once. |
| `disabled` | The checks are switched off in this installation's settings. |

In every case, do the whole rewrite
yourself and deliver it in this turn: compare facts sentence by sentence
yourself instead, and mention in a few words that the check was not available.

## Nothing is saved by the tools

`humanize_check` and `humanize_status` change nothing: no message is edited, no
note is written, no version is created. Nothing is saved; a humanized file
exists only because you saved a copy with the document tools.

If the user wants another answer to the same prompt, use **Rewrite naturally**
from the response's ⋯ menu. It follows the ordinary retry path and keeps the old
answer as a selectable branch. Do not claim this tool edited an existing
transcript row.

## Disclosure

Rewriting someone's text is a normal request; do it. Only if the person says
the result must be declared as their own unaided work (graded coursework, a
required AI disclosure) mention once, briefly, that a rewrite does not change
that obligation, then carry on.

## A worked loop

```
humanize_check  original: "<the exact paragraphs>"
                rewrite:  "<your rewrite, same paragraph count>"
→ { done: false, revise: [1], review: [0],
    next: "Revise paragraphs 1: fix every fact and style flag, and rewrite
           more deeply wherever AI likelihood is above 50. Read the meaning
           flags on paragraphs 0." }
```

Rewrite paragraph 1, read paragraph 0's flag, call `humanize_check` again with
the full updated rewrite, and deliver once `done` is true or after the third
check.
