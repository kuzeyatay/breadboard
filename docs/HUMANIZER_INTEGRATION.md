# Humanizer — the `/humanize` loop

Since 2026-12-02 Breadboard has **no local rewriting model**. The agent writes
the rewrite; a local checker judges it; the `/humanize` skill loops until the
checker is satisfied. The removed engines (the gohumanize 4B and 12B GGUFs under
llama.cpp, and the original BART sentence rewriter) are in git history before
this date, as is the earlier 858-line version of this document.

Why: the local models never moved the detector (every 4B and 12B rewrite of ten
AI drafts still scored 100) and needed a fact gate strict enough that most
paragraphs came back unchanged. Agent rewrites, checked paragraph by paragraph,
were the only versions that read human and scored lower (round two of the
bake-off: 99 → 34, 100 → 47, 99 → 6 on three of four drafts).

## The loop (hermes-skills/prebuilt/humanize/SKILL.md)

1. Take the exact original (paste, transcript or file).
2. The agent writes a full rewrite, one paragraph per original paragraph;
   headings, code, tables and formulas untouched.
3. `humanize_check { original, rewrite }`.
4. Revise only the paragraphs in `revise` (fact or style flags, or AI
   likelihood above the target of 50); read the meaning flags in `review` and
   fix a claim only if it really moved.
5. Check again; stop when `done`, or after three checks. An unresolved fact
   flag is never delivered: the original wording goes back for that sentence.
6. Deliver in the form it came in: a passage as text, a file as a humanized
   **copy** next to the original.

## `humanize_check`

Agent tool (Hermes plugin `hermes-agent/plugins/breadboard/__init__.py` →
`/api/hermes/tools/humanizer` → `humanizerCheck` → service `POST /check`), also
offered by the Word assistant after it opens the humanize skill
(`lib/hermes/genoffice-writing-skills.ts`). Both present the report through
`lib/humanizer/check-presentation.ts`, so the loop behaves the same everywhere.

What comes back, per paragraph (`services/humanizer-service/breadboard_humanizer/checker.py`):

| Severity | Codes | Force |
| --- | --- | --- |
| `fact` | `literal_removed`, `literal_invented` (with the values, e.g. `World Health Organization`), `rating_changed`, `empty_rewrite`, `invalid_unicode` | fix |
| `style` | `em_dash`, `hype`, `meta_commentary`, `new_emphasis`, `repeated_text` | fix |
| `structure` | `block_kind_changed`, `protected_block_changed`; document-level `paragraphs_changed` | fix |
| `meaning` | `negation_changed` (words added/removed), `hedge_dropped` (which hedges) | read and judge |
| `review` | `length_changed`, `truncated_start`; document-level `unchanged` | read |

Plus `aiLikelihood { original, rewrite }` (0-100 in the tool output; null
under 25 words), `overall`, `revise`, `review`, `done` and a one-sentence
`next`. The meaning flags are lexical proxies: "that isn't a reason to stop
watching costs" adds a "not" and keeps the meaning, so they never block `done`.

Unlike the old engine's gate, flags name the values involved. They go back to
the agent that already holds both texts and are never logged.

`humanize_status` wakes the service and reports whether the checks can run.

## The detector

`desklib/ai-text-detector-v1.01` (DeBERTa-v3-large, MIT), pinned by revision
and SHA-256 in `detector.py`. Measured here: human essay excerpts 8-17, AI
drafts 100. It downloads (1.7 GB) on the first `/check` or `/detect`, in the
background, only when 2 GB would remain free afterwards; a checksum mismatch
moves the file aside to `.rejected`. While it downloads, `/check` still returns
every flag with null scores. It loads on first use (fp16 on CUDA, fp32 on CPU)
and unloads after `BREADBOARD_HUMANIZER_IDLE_UNLOAD_SECONDS` (default 300).

Location: `BREADBOARD_HUMANIZER_MODELS_DIR`, else `<HOME>/models`, then
`detector/desklib--ai-text-detector-v1.01/<revision>`. Point the variable at a
roomier drive when the data drive is short of space.

The score is one detector's opinion, not evidence of authorship. The skill
never quotes it unless asked.

## Service

`services/humanizer-service/breadboard_humanizer`, loopback only, per-launch bearer.

| Route | |
| --- | --- |
| `GET /health` | detector state (`detectorState`), versions; the "model" fields describe the detector |
| `POST /check` | `{ original, rewrite }` → the report above |
| `POST /detect` | `{ texts }` → P(machine-written) per text |
| `POST /humanize`, `/cancel` | `410 humanizer_removed` |

Modules: `server.py`, `checker.py`, `detector.py`, `preservation.py` (the
literal, negation, hedge, rating, em-dash and hype checks), `chunking.py`
(Markdown segmentation used by preservation). Logs carry counts and durations,
never text.

## Dashboard

- `lib/humanizer/service.ts`: `humanizerCheck`, `humanizerDetect`,
  `humanizerHealth`, `humanizerToolStatus`, and `humanizerRewrite`, which runs
  the loop below.
- Scores shown under answers (`review.ts`, `rewrite-status.tsx`) use the
  detector ("AI likelihood"), falling back to `lib/prose-score` ("Style
  score") only for old saved versions or when the detector cannot answer.
- Standing automatic rewriting ("Rewrite naturally" switch, Learn's post-build
  pass, artifacts and garden notes) runs the same loop on the server,
  `lib/humanizer/loop.ts`. The user's chosen model (via the local ChatMock
  endpoint) rewrites every prose block of 8+ words; headings, code, tables and
  frontmatter keep their bytes. `/check` judges; the model revises only the
  `revise` paragraphs and is shown each `review` flag once; at most three
  checks. With no person reading, adoption is stricter than the skill: a
  paragraph is kept only in a version with no fact, style or structure flag,
  and a meaning flag must have been confirmed by the model (returned
  unchanged). Otherwise the original paragraph stays. One final check verifies
  exactly what is returned. The TS block splitter mirrors `checker.blocks`, so
  paragraph numbers agree. There is no second "recovery" pass any more.

## Installed builds

The humanizer venv (CPU torch) runs the detector on the CPU; a dev venv with
CUDA torch runs it on the GPU. No llama.cpp runtime ships for the humanizer any
more (`bin/humanizer-llama` and the `BREADBOARD_HUMANIZER_*_LLAMA_SERVER`
variables are gone). Model weights are never shipped.

## Configuration

```
HUMANIZER_MODE                         local | disabled
BREADBOARD_HUMANIZER_HOME / _PORT / _SECRET / _DEVICE
BREADBOARD_HUMANIZER_MODELS_DIR        where the detector downloads
BREADBOARD_HUMANIZER_IDLE_UNLOAD_SECONDS
BREADBOARD_HUMANIZER_TIMEOUT_MS
```

The service is an optional leaf: its absence never stops Breadboard starting.

## Tests

```
humanizer-service:  python -m unittest discover -s tests -t .
dashboard:          node --test tests/humanize*.test.mjs tests/humanizer*.test.mjs
hermes-agent:       pytest tests/plugins/test_breadboard_humanizer.py
```
