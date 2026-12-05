# Companion usefulness QA

Model `gpt-6.2-sol`, 8 turns, 2026-11-30 23:30 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 2)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 5)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 6)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 8)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| engine | view | view | Step through the four strokes and watch the piston move and each valve open or close. |
| steps-not-mechanism | none | none | not_helpful |
| heart | view | view | Step through a heartbeat to see where blood flows and which valves are open at each stage. |
| relay | view | view | Toggle coil power and watch the armature move, the contacts open or close, and the load current change. |
| moon | view | view | Step through four orbital positions and compare the Moon's sunlit half with the portion visible from Earth. |
| rectifier | view | view | Switch between AC half cycles to see which diode pair conducts and why the load current keeps its direction. |
| lever | view or none | view | Move the push point and see how the required force and travel distance change. |
| sourdough | none | none | not_helpful |

## How long a view takes to build and review

6 views: median 31 s, fastest 22 s, slowest 57 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| engine | HELPFUL | HELPFUL | Switching strokes lets the reader see which way the piston moves, which valves open, and where gases enter or leave. |
| heart | HELPFUL | HELPFUL | Switching between diastole and systole lets the reader see which valves open and where blood flows on both sides of the heart. |
| relay | HELPFUL | HELPFUL | Toggling the coil power lets the reader see the armature move, the contacts meet or separate, and the load turn on or off. |
| moon | HELPFUL | HELPFUL | Switching phases lets the reader see the Moon move around Earth while its sunlit half keeps pointing toward the Sun, changing how much of that half faces Earth. |
| rectifier | HELPFUL | HELPFUL | Switching half cycles highlights the conducting diode pair and shows that current flows through the load in the same direction in both cases. |
| lever | HELPFUL | HELPFUL | Moving the push point shows how the required force and the hand's travel distance change while the load stays fixed. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
