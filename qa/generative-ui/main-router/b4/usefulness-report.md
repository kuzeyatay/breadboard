# Companion usefulness QA

Model `gpt-6-luna`, 9 turns, 2026-12-01 04:50 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 2)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 7)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 5)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 9)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| food | photos | photos | Pastel de nata, Bacalhau à Brás, Bifana, caldo verde |
| tracker | gadget | gadget |  |
| mortgage-followup | none | none | recent_view |
| engine | view | view | Step through each stroke to see the piston move and the intake and exhaust valves open or close. |
| steps-not-mechanism | none | none | not_helpful |
| heart | view | view | Step through a heartbeat to see which valves open or close and where blood flows. |
| relay | view | view | Toggle coil power to watch the armature move and see which contacts open or close. |
| moon | view | view | Move the Moon around Earth and compare its sunlit half with the portion visible from Earth. |
| rectifier | view | view | Switch between AC half cycles to see which diode pair conducts and trace the unchanged current direction through the load. |

## How long a view takes to build and review

5 views: median 30 s, fastest 24 s, slowest 62 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| engine | HELPFUL | HELPFUL | Switching strokes lets the reader see where the piston starts and ends, which valves open, and which way the gases flow during intake and exhaust. |
| heart | HELPFUL | HELPFUL | Switching between diastole and systole lets the reader see which valves open and where blood flows on both sides of the heart. |
| relay | HELPFUL | HELPFUL | Toggling the coil lets the reader see the armature move, the contacts open or close, and the load switch on or off. |
| moon | HELPFUL | HELPFUL | Switching phases lets the reader see the Moon move around Earth and compare its sunlit half with the half facing Earth. |
| rectifier | HELPFUL | HELPFUL | Switching half cycles shows which diode pair conducts, which AC terminal is positive, and why current still flows through the load from right to left. |

## Photos

4 of 4 subjects got a picture (100%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| food | Pastel de nata (wikipedia); Bacalhau à Brás (wikipedia); Bifana (wikipedia); caldo verde (wikipedia) |  |
