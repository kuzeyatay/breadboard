# Companion usefulness QA

Model `gpt-6-luna`, 6 turns, 2026-12-01 02:02 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 1)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 3)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 3)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 6)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| lever | view or none | none | not_helpful |
| sourdough | none | none | not_helpful |
| steam-history | none or photos | none | steam engine |
| em-induction | view | view | Step the magnet through the coil and reverse its motion to see how the induced current changes direction. |
| em-lorentz | view | view | Adjust the electron's speed and field strength to see how its circular path and radius change. |
| em-field-wire | view | view | Adjust current and distance to see how circular field lines spread out and how field strength changes. |

## How long a view takes to build and review

3 views: median 21 s, fastest 19 s, slowest 35 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| em-induction | HELPFUL | HELPFUL | Switching between pushing, holding, and pulling lets the reader see the current arrow reverse with the coil's near pole and disappear when the magnet stops. |
| em-lorentz | HELPFUL | HELPFUL | The reader can change the electron's speed and the field strength and see the circular path resize as the calculated radius updates. |
| em-field-wire | HELPFUL | ESSENTIAL | The reader can see the circular field around the wire, reverse the current to watch the direction flip, and change the distance to read the field strength. |

## Photos

0 of 1 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| steam-history |  | not found: steam engine |
