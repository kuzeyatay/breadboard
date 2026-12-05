# Companion usefulness QA

Model `gpt-6-luna`, 6 turns, 2026-12-01 01:42 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 3)
- FAIL: Missed companions (turns that should get one) at most 34% (1 of 1)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 0)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 6)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333831 | none or view | none | not_helpful |
| real-29333847 | view | **none** | Compare a low-dimensional grid with a high-dimensional grid to see how quickly the number of cells grows. (built, then invalid: ) |
| real-29333851 | none | none | not_helpful |
| real-29333861 | none | none | not_helpful |
| real-29333885 | view or none | none | Rotate and inspect a 3D margin diagram, then adjust the separating plane to see how the margin changes. (built, then dropped: not useful: confusing (second reader: At the default setting, the drawing shows a zero-length step instead of the answer's \(1/\sqrt{2}\), and it never shows the blue step along \(x_3=1\) for comparison.)) |
| real-29333887 | none | none | not_helpful |

## How long a view takes to build and review

2 views: median 57 s, fastest 34 s, slowest 57 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
