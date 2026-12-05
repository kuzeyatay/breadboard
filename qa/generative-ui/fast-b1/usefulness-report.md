# Companion usefulness QA

Model `gpt-6.2-sol`, 14 turns, 2026-11-30 23:23 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 7)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 2)
- FAIL: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (1 of 4)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 14)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333847 | view | view | Change the number of dimensions and see how quickly the fraction of points near the center shrinks. |
| real-29333885 | view or none | view | Rotate a 3D decision plane and move a point to see how its perpendicular distance changes. |
| real-29333897 | none | none | picture_not_asked |
| real-29333912 | none or view | none | point-to-plane distance |
| real-29333921 | none | none | vector projection |
| real-29333927 | none | none | not_helpful |
| essay | none | none | not_helpful |
| code | none | none | not_helpful |
| feelings | none | none | not_helpful |
| plan | none | none | not_helpful |
| fact | none or photos | none | not_helpful |
| compare | none or photos | none | not_helpful |
| mortgage | view | view | Adjust the interest rate, loan amount, and term to see how monthly payments and total interest change. |
| recipe | view or none | view | Enter the number of guests to recalculate the amount of each ingredient instantly. |

## How long a view takes to build and review

4 views: median 22 s, fastest 13 s, slowest 24 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333847 | ESSENTIAL | CONFUSING | The slider correctly counts boxes near the center, but the chart plots negative feature counts on an unlabeled vertical scale, making them easy to mistake for fractions. |
| real-29333885 | HELPFUL | HELPFUL | Moving the training point in the 2D slice shows how the dashed step shrinks to zero at the decision plane and grows again as the signed score changes sign. |
| mortgage | HELPFUL | HELPFUL | The reader can change the loan amount, rate, or term and see how a half-point rate change affects both the monthly payment and total interest. |
| recipe | HELPFUL | ESSENTIAL | The reader can enter their guest count and get all four quantities recalculated, with half eggs rounded up and the exact amount shown. |

## Photos

0 of 2 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333912 |  | not found: point-to-plane distance |
| real-29333921 |  | not found: vector projection |
