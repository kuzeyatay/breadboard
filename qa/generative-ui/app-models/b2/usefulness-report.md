# Companion usefulness QA

Model `gpt-6-luna`, 6 turns, 2026-12-01 01:40 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 1)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 2)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 4)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 6)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333719 | none | none | not_helpful |
| real-29333776 | view | view | Adjust the number of features and see how nearest and farthest neighbour distances spread apart or converge. |
| real-29333778 | view or none | view | Adjust the dimension and see how the box width changes to contain 10 of 1,000 uniformly distributed points. |
| real-29333780 | view | view | Adjust the dimension count and see the fraction of points within a fixed radius shrink. |
| real-29333782 | view or none | view | Drag a point across the line to see how its predicted class changes. |
| real-29333784 | view or none | none | not_helpful |

## How long a view takes to build and review

4 views: median 45 s, fastest 17 s, slowest 51 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333776 | ESSENTIAL | ESSENTIAL | The slider lets the reader see the illustrative near and far markers draw closer in percentage terms as features are added, while the readout shows how the actual distances change. |
| real-29333778 | ESSENTIAL | ESSENTIAL | Switching between 1, 10, and 100 dimensions lets the reader see the shaded interval widen on the same ruler while the expected fraction of points inside stays at 1%. |
| real-29333780 | ESSENTIAL | ESSENTIAL | The plot lets the reader see how sharply the expected share within radius 0.5 drops as dimensions are added, from 100% in 1D to 0.25% in 10D. |
| real-29333782 | HELPFUL | HELPFUL | The sliders let the reader move the point across the line and watch the prediction switch from Class B to Class A as it reaches the boundary. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
