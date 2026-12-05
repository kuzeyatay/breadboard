# Companion usefulness QA

Model `gpt-6.2-sol`, 9 turns, 2026-11-30 23:28 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 1)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 7)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 4)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 9)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| mortgage | view | view | Adjust the interest rate, loan amount, and term to compare monthly payments and total interest. |
| recipe | view or none | view | Enter your guest count to recalculate all four ingredient amounts. |
| quiz | view | view | Enter each Nordic capital from memory and get immediate feedback. |
| chart | view | view | Trace world population since 1950 and inspect estimates for individual years. |
| budapest | photos | photos | Fisherman's Bastion, Széchenyi Chain Bridge, Hungarian Parliament Building, Széchenyi Thermal Bath, Gellért Hill, Castle Hill |
| animal | photos | photos | capybara |
| food | photos | photos | Pastel de nata, Bacalhau à Brás, Bifana, caldo verde |
| tracker | gadget | gadget |  |
| mortgage-followup | none | none | recent_view |

## How long a view takes to build and review

4 views: median 21 s, fastest 17 s, slowest 31 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| mortgage | HELPFUL | HELPFUL | The reader can change the loan amount, term, or rate and see how a half-point rate change affects monthly payments and total interest. |
| recipe | ESSENTIAL | ESSENTIAL | The reader can enter any positive whole number of guests and get scaled ingredient amounts, with the egg count rounded up for odd group sizes. |
| quiz | ESSENTIAL | ESSENTIAL | The reader can type all five capitals from memory and get immediate feedback on each answer. |
| chart | ESSENTIAL | ESSENTIAL | The requested line chart shows how world population rose from 1950 to 2020, and the slider gives clearly labeled estimates for years between the decade marks. |

## Photos

10 of 11 subjects got a picture (91%); 0 pictures came from the user's own Garden documents; the relevance check rejected 1 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| budapest | Fisherman's Bastion (wikipedia); Széchenyi Chain Bridge (wikipedia); Hungarian Parliament Building (wikipedia); Széchenyi Thermal Bath (web); Gellért Hill (wikipedia) | rejected: Castle Hill (web) |
| animal | capybara (wikipedia) |  |
| food | Pastel de nata (wikipedia); Bacalhau à Brás (wikipedia); Bifana (wikipedia); caldo verde (wikipedia) |  |
