# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 04:44 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 7)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 2)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 3)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333008 | none | none | decision boundary, threshold plane |
| real-29333203 | none | none | not_helpful |
| real-29333499 | none | none | not_helpful |
| real-29333521 | none | none | least squares projection |
| real-29333535 | none | none | not_helpful |
| real-29333549 | none | none | not_helpful |
| real-29333719 | none | none | not_helpful |
| real-29333776 | view | view | Change the number of features and watch the nearest and farthest distances converge relative to each other. |
| real-29333778 | view or none | view | Adjust the dimension to see how much wider a box must be to hold the same fraction of points. |
| real-29333780 | view | view | Change the dimension and watch the fraction of points inside the same radius shrink. |
| real-29333782 | view or none | none | Move and rotate the line to see which points change predicted class and when one line can't separate them. (built, then dropped: not useful: confusing (second reader: The plot uses the answer's three points, but it replaces the simple x + y = 5 rule with unexplained weights and an offset, shifting attention from moving a point across the line to moving the line itself.)) |
| real-29333784 | view or none | none | not_helpful |

## How long a view takes to build and review

4 views: median 35 s, fastest 27 s, slowest 46 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333776 | ESSENTIAL | ESSENTIAL | The slider lets the reader see the illustrative nearest and farthest distances grow while the percentage gap between them shrinks. |
| real-29333778 | ESSENTIAL | ESSENTIAL | The adjustable ruler lets the reader see how the shaded interval grows from 1% in 1D to 95.5% in 100D while the expected count stays at 10. |
| real-29333780 | ESSENTIAL | ESSENTIAL | The bar chart shows how the share inside the fixed radius shrinks, and the slider lets the reader check the expected share and point count for any dimension from 1 to 100. |

## Photos

0 of 3 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333008 |  | not found: decision boundary; not found: threshold plane |
| real-29333521 |  | not found: least squares projection |
