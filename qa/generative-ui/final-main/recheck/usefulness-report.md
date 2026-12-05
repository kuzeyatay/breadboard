# Companion usefulness QA

Model `gpt-6-luna`, 1 turns, 2026-12-01 05:38 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 0)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 1)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 1)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 1)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| mortgage | view | view | Adjust the interest rate and compare monthly payments and total interest with the 3.9% baseline. |

## How long a view takes to build and review

1 views: median 22 s, fastest 22 s, slowest 22 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| mortgage | HELPFUL | HELPFUL | The slider lets the reader try their own interest rate and see how the monthly payment and total interest change from the 3.9% baseline. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
