# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 04:46 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 8)
- FAIL: Missed companions (turns that should get one) at most 34% (1 of 1)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 1)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333831 | none or view | view | Switch the corner labels and move a line to see why only the two diagonal labelings resist separation. |
| real-29333847 | view | **none** | Change the number of dimensions and see how quickly the fraction of points near the center shrinks. (built, then dropped: not useful: confusing (reader of the corrected page: The slider shows the chance of landing in a newly defined center, not how much of the grid the answer's 100 data points can cover.)) |
| real-29333851 | none | none | not_helpful |
| real-29333861 | none | none | not_helpful |
| real-29333885 | view or none | none | Rotate a 3D decision plane and move a point to see how the margin formula measures perpendicular distance. (built, then dropped: not useful: confusing (second reader: The distance updates correctly, but the drawing makes the starting point look like it's already on the plane and leaves out the blue step the answer contrasts with the perpendicular one.)) |
| real-29333887 | none | none | decision plane |
| real-29333889 | none | none | not_helpful |
| real-29333891 | none | none | not_helpful |
| real-29333897 | none | none | not_helpful |
| real-29333912 | none or view | none | point-to-plane distance |
| real-29333921 | none | none | not_helpful |
| real-29333927 | none | none | not_helpful |

## How long a view takes to build and review

3 views: median 80 s, fastest 43 s, slowest 80 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333831 | HELPFUL | HELPFUL | The reader can flip the labels on the same four corners and move the line to see which labelings it can separate. |

## Photos

0 of 2 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333887 |  | not found: decision plane |
| real-29333912 |  | not found: point-to-plane distance |
