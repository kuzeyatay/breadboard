# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 05:30 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 7)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 2)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 4)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333008 | none | none | decision boundary, weighted-sum plane |
| real-29333203 | none | none | not_helpful |
| real-29333499 | none | none | not_helpful |
| real-29333521 | none | none | least squares projection |
| real-29333535 | none | none | not_helpful |
| real-29333549 | none | none | not_helpful |
| real-29333719 | none | none | not_helpful |
| real-29333776 | view | view | Slide the feature count to see how nearest and farthest distances change, both absolutely and relative to each other. |
| real-29333778 | view or none | view | Slide the dimension count to see how wide each side must be to enclose 1% of the volume. |
| real-29333780 | view | view | Set a distance, then step through dimensions to see how the fraction of points within that distance changes. |
| real-29333782 | view or none | view | Move the line and watch points switch predicted classes as the boundary crosses them. |
| real-29333784 | view or none | none | not_helpful |

## How long a view takes to build and review

4 views: median 27 s, fastest 15 s, slowest 31 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333776 | ESSENTIAL | ESSENTIAL | The slider lets the reader see both illustrative neighbours move farther from zero on a fixed scale while their gap generally shrinks as a percentage of the nearer distance. |
| real-29333778 | ESSENTIAL | ESSENTIAL | The adjustable ruler lets the reader see how the shaded width grows as dimensions increase, even though the box still contains only 1% of the total volume. |
| real-29333780 | ESSENTIAL | ESSENTIAL | The graph shows how the expected share shrinks as you add dimensions, and you can move the marker from 1 to 100 dimensions while keeping the distance fixed at 0.5. |
| real-29333782 | HELPFUL | HELPFUL | The slider lets the reader move the boundary and watch the answer's three points change predicted class as the line passes them. |

## Photos

0 of 3 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333008 |  | not found: decision boundary; not found: weighted-sum plane |
| real-29333521 |  | not found: least squares projection |
