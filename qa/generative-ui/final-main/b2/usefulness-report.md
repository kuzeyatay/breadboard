# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 05:32 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 8)
- FAIL: Missed companions (turns that should get one) at most 34% (1 of 1)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 2)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333831 | none or view | view | Switch square-corner labels and move a line to see why opposite diagonals cannot be separated. |
| real-29333847 | view | **none** | Change the dimension and see how quickly the fraction of space near the center shrinks. (built, then dropped: not useful: confusing (reader of the corrected page: The slider shows how a newly defined center shrinks, rather than showing how the number of bins grows and leaves the same 100 data points spread thin.)) |
| real-29333851 | none | none | not_helpful |
| real-29333861 | none | none | not_helpful |
| real-29333885 | view or none | view | Rotate a 3D decision plane and move a point to see how the margin formula measures perpendicular distance. |
| real-29333887 | none | none | decision plane margin |
| real-29333889 | none | none | not_helpful |
| real-29333891 | none | none | not_helpful |
| real-29333897 | none | none | not_helpful |
| real-29333912 | none or view | none | point-to-plane distance |
| real-29333921 | none | none | vector projection |
| real-29333927 | none | none | not_helpful |

## How long a view takes to build and review

3 views: median 46 s, fastest 27 s, slowest 65 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333831 | HELPFUL | HELPFUL | The reader can flip the square's corner labels, move the separating line, and see why the two diagonals' shared center makes those labelings impossible to separate. |
| real-29333885 | HELPFUL | HELPFUL | Moving the point in the worked example shows how the dashed perpendicular step changes and why its length is the absolute value of the score. |

## Photos

0 of 3 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333887 |  | not found: decision plane margin |
| real-29333912 |  | not found: point-to-plane distance |
| real-29333921 |  | not found: vector projection |
