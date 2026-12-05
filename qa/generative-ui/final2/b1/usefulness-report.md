# Companion usefulness QA

Model `gpt-6.2-sol`, 10 turns, 2026-11-30 23:26 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 7)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 2)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 3)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 10)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333008 | none | none | not_helpful |
| real-29333203 | none | none | not_helpful |
| real-29333499 | none | none | not_helpful |
| real-29333521 | none | none | not_helpful |
| real-29333535 | none | none | not_helpful |
| real-29333549 | none | none | not_helpful |
| real-29333719 | none | none | not_helpful |
| real-29333776 | view | view | Change the feature count and watch the nearest and farthest distances converge relative to their scale. |
| real-29333778 | view or none | view | Adjust the dimension and see how a box containing 1% of the volume grows wider along each axis. |
| real-29333780 | view | view | Change the dimension and watch the fraction of points within the same radius shrink. |

## How long a view takes to build and review

3 views: median 29 s, fastest 20 s, slowest 30 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333776 | ESSENTIAL | ESSENTIAL | The slider lets the reader see the illustrative nearest and farthest distances bunch together on a relative scale as features are added, while the readout shows how their actual distances change. |
| real-29333778 | ESSENTIAL | ESSENTIAL | The adjustable ruler shows what the user asked to picture: how the shaded width on each axis grows from 1% in 1D to 95.5% in 100D while the box still covers just 1% of the total volume. |
| real-29333780 | ESSENTIAL | ESSENTIAL | The adjustable plot shows how the expected share within radius 0.5 drops as you add dimensions, and the readout gives the share even when it's too small to see on the plot. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
