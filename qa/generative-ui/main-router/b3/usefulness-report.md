# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 04:48 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 4)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 5)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 4)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| essay | none | none | not_helpful |
| code | none | none | not_helpful |
| feelings | none | none | not_helpful |
| plan | none | none | not_helpful |
| fact | none or photos | none | not_helpful |
| compare | none or photos | none | not_helpful |
| mortgage | view | view | Adjust the interest rate to compare monthly payments and total interest over 30 years. |
| recipe | view or none | view | Set the guest count to recalculate the flour, milk, eggs, and butter. |
| quiz | view | view | Enter each capital and get immediate feedback before moving to the next country. |
| chart | view | view | Inspect world population estimates by year and compare how quickly the total grew across decades. |
| budapest | photos | photos | Fisherman's Bastion, Széchenyi Chain Bridge, Hungarian Parliament Building, Széchenyi Thermal Bath, Gellért Hill, Castle Hill |
| animal | photos | photos | capybara |

## How long a view takes to build and review

4 views: median 33 s, fastest 17 s, slowest 34 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| mortgage | HELPFUL | HELPFUL | The slider lets the reader test rates between 3.4% and 4.4% and see how each rate changes the monthly payment and total interest. |
| recipe | ESSENTIAL | ESSENTIAL | The reader can enter their guest count and get all four ingredient amounts, with eggs rounded up for odd counts as the answer directs. |
| quiz | ESSENTIAL | ESSENTIAL | The companion lets the reader type all five capitals from memory, get feedback after each guess, and see a final score. |
| chart | ESSENTIAL | ESSENTIAL | The line chart shows the population trend the reader asked to see, and the controls let them compare annualized growth and population added across decades. |

## Photos

6 of 7 subjects got a picture (86%); 0 pictures came from the user's own Garden documents; the relevance check rejected 1 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| budapest | Fisherman's Bastion (wikipedia); Széchenyi Chain Bridge (wikipedia); Hungarian Parliament Building (wikipedia); Széchenyi Thermal Bath (web); Gellért Hill (wikipedia) | rejected: Castle Hill (web) |
| animal | capybara (wikipedia) |  |
