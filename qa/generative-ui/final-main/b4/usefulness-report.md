# Companion usefulness QA

Model `gpt-6-luna`, 9 turns, 2026-12-01 05:35 UTC.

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
| engine | view | view | Step through the cycle to see the piston move and each valve open or close. |
| steps-not-mechanism | none | none | not_helpful |
| heart | view | view | Step through a heartbeat to see blood flow change as each valve opens or closes. |
| relay | view | view | Toggle coil power and watch the armature move, changing which contacts complete the circuit. |
| moon | view | view | Move the Moon around Earth and compare its sunlit half with the portion visible from Earth. |
| rectifier | view | view | Switch AC polarity to trace current through the conducting diode pair and see why load current keeps its direction. |

## How long a view takes to build and review

5 views: median 31 s, fastest 23 s, slowest 41 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| engine | HELPFUL | HELPFUL | Switching between strokes lets the reader see which way the piston moves, which valves open, and where gases flow. |
| heart | HELPFUL | HELPFUL | Switching between filling and pumping lets the reader see which valves open and follow the direction of blood flow on both sides of the heart. |
| relay | HELPFUL | HELPFUL | Toggling coil power lets the reader see the armature move, the contacts touch or separate, and the load switch on or off. |
| moon | HELPFUL | HELPFUL | Switching phases moves the Moon around Earth and shows how much of its sunlit half faces Earth at each position. |
| rectifier | HELPFUL | HELPFUL | Switching half cycles shows the AC polarity reverse and the conducting diode pair change while the current arrow through the load keeps pointing the same way. |

## Photos

4 of 4 subjects got a picture (100%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| food | Pastel de nata (wikipedia); Bacalhau à Brás (wikipedia); Bifana (wikipedia); caldo verde (wikipedia) |  |
