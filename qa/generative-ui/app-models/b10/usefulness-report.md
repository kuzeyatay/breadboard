# Companion usefulness QA

Model `gpt-6-luna`, 6 turns, 2026-12-01 02:03 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 2)
- PASS: Missed companions (turns that should get one) at most 34% (1 of 4)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 3)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 6)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| em-rc | view | view | Adjust resistance or capacitance and step through how the capacitor voltage rises toward the supply voltage. |
| optics-refraction | view | **none** | not_helpful |
| waves-standing | view | view | Step through the first string modes to see their node patterns and how each frequency relates to the fundamental. |
| mechanics-projectile | view | view | Set the launch angle to compare the ball's horizontal range at 20 m/s. |
| em-definition | none | none | electric potential energy |
| physics-derivation | none | none | not_helpful |

## How long a view takes to build and review

3 views: median 18 s, fastest 15 s, slowest 22 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| em-rc | HELPFUL | HELPFUL | The sliders let the reader change time, resistance, and capacitance to see how the capacitor voltage and time constant change. |
| waves-standing | HELPFUL | ESSENTIAL | The reader can switch between the first three harmonics to see where each mode's loops and nodes are and compare their frequencies. |
| mechanics-projectile | HELPFUL | HELPFUL | The slider calculates the range for any whole-degree angle at 20 m/s, and the chart shows how the range rises to a peak at 45° and falls symmetrically. |

## Photos

0 of 1 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| em-definition |  | not found: electric potential energy |
