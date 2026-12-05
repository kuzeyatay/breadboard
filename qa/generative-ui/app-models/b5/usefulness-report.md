# Companion usefulness QA

Model `gpt-6-luna`, 6 turns, 2026-12-01 01:44 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 4)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 0)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 0)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 6)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| essay | none | none | not_helpful |
| code | none | none | not_helpful |
| feelings | none | none | not_helpful |
| plan | none | none | not_helpful |
| fact | none or photos | none | not_helpful |
| compare | none or photos | none | Pixel 9, iPhone 16 |

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|

## Photos

0 of 2 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 2 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| compare |  | rejected: Pixel 9 (web); rejected: iPhone 16 (web) |
