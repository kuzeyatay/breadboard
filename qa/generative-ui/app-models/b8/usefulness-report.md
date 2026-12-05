# Companion usefulness QA

Model `gpt-6-luna`, 6 turns, 2026-12-01 01:59 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 1)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 5)
- FAIL: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (1 of 5)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 6)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| engine | view | view | Step through the four strokes and see how the piston and valves move in each. |
| steps-not-mechanism | none | none | not_helpful |
| heart | view | view | Step through one heartbeat and see which chambers contract and which valves open. |
| relay | view | view | Step through how coil current moves the armature and changes the contact state. |
| moon | view | view | Step through the Moon's orbit to see how sunlight and our viewing angle create each phase. |
| rectifier | view | view | Step through each half-cycle to see which diode pair conducts and how current keeps the same direction. |

## How long a view takes to build and review

5 views: median 26 s, fastest 19 s, slowest 34 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| engine | HELPFUL | HELPFUL | Switching between strokes lets the reader see which way the piston moves, which valves are open, and where gases enter or leave. |
| heart | HELPFUL | CONFUSING | The stage selector shows how flow changes, but the mitral and tricuspid labels overlap, making it hard to read which valves are open or closed. |
| relay | HELPFUL | HELPFUL | The reader can toggle the coil current and watch the armature move so the contacts touch or separate. |
| moon | HELPFUL | HELPFUL | Switching phases shows the Moon's position relative to Earth and the Sun, with the sunlit side highlighted so you can see how much of it faces Earth. |
| rectifier | HELPFUL | HELPFUL | Switching between half cycles highlights the conducting diode pair and shows that current flows through the load in the same direction both times. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
