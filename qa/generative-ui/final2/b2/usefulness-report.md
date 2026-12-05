# Companion usefulness QA

Model `gpt-6.2-sol`, 10 turns, 2026-11-30 23:27 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 5)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 1)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 3)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 10)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333782 | view or none | view | Move the boundary line and watch points switch predicted classes as the line crosses them. |
| real-29333784 | view or none | none | not_helpful |
| real-29333831 | none or view | none | short_followup |
| real-29333847 | view | view | Change the dimension count and see how quickly the fraction of points in a fixed-size neighborhood shrinks. |
| real-29333851 | none | none | not_helpful |
| real-29333861 | none | none | not_helpful |
| real-29333885 | view or none | view | Rotate the separating plane and drag a point to see how its perpendicular distance changes. |
| real-29333887 | none | none | 3D decision plane, perpendicular margin |
| real-29333889 | none | none | not_helpful |
| real-29333891 | none | none | not_helpful |

## How long a view takes to build and review

3 views: median 21 s, fastest 14 s, slowest 27 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333782 | HELPFUL | HELPFUL | Moving the cutoff shifts the line and recolors the answer's three fixed points, so the reader can see exactly when each prediction changes. |
| real-29333847 | ESSENTIAL | ESSENTIAL | The slider lets you add features and see on the graph how each one cuts the share of uniformly spread points in a single box by a factor of ten. |
| real-29333885 | HELPFUL | HELPFUL | Moving the point or rotating the plane lets the reader see how /u · a/ tracks the dashed perpendicular distance and how that distance differs from the blue step that keeps x₃ fixed. |

## Photos

0 of 2 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333887 |  | not found: 3D decision plane; not found: perpendicular margin |
