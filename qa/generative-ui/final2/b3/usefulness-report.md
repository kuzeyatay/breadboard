# Companion usefulness QA

Model `gpt-6.2-sol`, 10 turns, 2026-11-30 23:27 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 7)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 0)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 0)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 10)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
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

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|

## Photos

0 of 2 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333912 |  | not found: point-to-plane distance |
| real-29333921 |  | not found: vector projection |
