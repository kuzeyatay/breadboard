# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 05:33 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 4)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 4)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 3)
- PASS: Every shown picture loads (0 broken)
- FAIL: No errors (1 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| essay | none | none | not_helpful |
| code | none | none | not_helpful |
| feelings | none | none | not_helpful |
| plan | none | none | not_helpful |
| fact | none or photos | photos | Berlin Wall |
| compare | none or photos | none | not_helpful |
| mortgage | view | error: http_502 | Adjust the mortgage rate, loan amount, and term to compare monthly payments and total interest. |
| recipe | view or none | view | Enter the number of guests to recalculate all four ingredient amounts. |
| quiz | view | view | Enter each capital from memory and check your answer before moving on. |
| chart | view | view | Trace world population growth since 1950 and compare how much it rose across decades. |
| budapest | photos | photos | Fisherman's Bastion, Széchenyi Chain Bridge, Hungarian Parliament Building, Széchenyi Thermal Bath, Gellért Hill, Castle Hill |
| animal | photos | photos | capybara |

## How long a view takes to build and review

3 views: median 31 s, fastest 13 s, slowest 32 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| recipe | HELPFUL | ESSENTIAL | The reader can enter any whole number of guests and instantly see the scaled amounts, with eggs rounded up for odd guest counts. |
| quiz | ESSENTIAL | ESSENTIAL | The reader can recall each capital, check their answer, and retry mistakes before moving on. |
| chart | ESSENTIAL | ESSENTIAL | It shows the requested population chart and lets the reader switch to a bar chart of how many people were added each decade. |

## Photos

7 of 8 subjects got a picture (88%); 0 pictures came from the user's own Garden documents; the relevance check rejected 1 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| fact | Berlin Wall (wikipedia) |  |
| budapest | Fisherman's Bastion (wikipedia); Széchenyi Chain Bridge (wikipedia); Hungarian Parliament Building (wikipedia); Széchenyi Thermal Bath (web); Gellért Hill (wikipedia) | rejected: Castle Hill (web) |
| animal | capybara (wikipedia) |  |
