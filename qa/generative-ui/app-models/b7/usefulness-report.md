# Companion usefulness QA

Model `gpt-6-luna`, 3 turns, 2026-12-01 01:47 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 1)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 2)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 0)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 3)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| food | photos | photos | pastel de nata, Bacalhau à Brás, bifana, caldo verde |
| tracker | gadget | gadget |  |
| mortgage-followup | none | none | not_helpful |

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|

## Photos

4 of 4 subjects got a picture (100%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| food | pastel de nata (wikipedia); Bacalhau à Brás (wikipedia); bifana (wikipedia); caldo verde (wikipedia) |  |
