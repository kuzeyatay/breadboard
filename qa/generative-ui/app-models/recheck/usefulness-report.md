# Companion usefulness QA

Model `gpt-6-luna`, 3 turns, 2026-12-01 02:05 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 0)
- PASS: Missed companions (turns that should get one) at most 34% (1 of 3)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 2)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 3)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333847 | view | view | Adjust the number of dimensions and sample points to see how quickly space grows sparse. |
| heart | view | view | Step through one heartbeat and see which chambers contract and which valves open. |
| optics-refraction | view | **none** | not_helpful |

## How long a view takes to build and review

2 views: median 38 s, fastest 35 s, slowest 38 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333847 | ESSENTIAL | ESSENTIAL | The sliders let the reader see how adding features or changing the sample size affects the maximum share of bins their points can cover. |
| heart | HELPFUL | HELPFUL | Switching stages lets the reader follow the flow arrows and see which valves are open, including the brief pressure rise when all four valves are closed. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
