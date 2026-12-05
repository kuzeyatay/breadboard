# Companion usefulness QA

Model `gpt-6-luna`, 6 turns, 2026-12-01 01:47 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 0)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 5)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 3)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 6)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| mortgage | view | view | Adjust the interest rate and compare monthly payments and total interest over 30 years. |
| recipe | view or none | none | Set the guest count and get the scaled amounts for each ingredient. (built, then dropped: not useful: confusing (second reader: The calculator scales the recipe, but it shows fractional eggs for odd guest counts instead of rounding up as the answer says, and silently caps the count at 100.)) |
| quiz | view | view | Answer capital-city questions one at a time and check each response. |
| chart | view | view | Compare world population across years to see how it has grown. |
| budapest | photos | photos | Fisherman's Bastion, Széchenyi Chain Bridge, Hungarian Parliament Building, Széchenyi Thermal Bath, Gellért Hill |
| animal | photos | photos | capybara |

## How long a view takes to build and review

4 views: median 29 s, fastest 19 s, slowest 46 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| mortgage | HELPFUL | HELPFUL | The slider lets the reader see how rates between the examples change the monthly payment and total interest, while the chart shows the trend across the full range. |
| quiz | ESSENTIAL | ESSENTIAL | The reader can type a capital for each of the five Nordic countries and get immediate feedback. |
| chart | ESSENTIAL | ESSENTIAL | The companion provides the requested chart, showing how world population rose from 2.5 billion in 1950 to 7.8 billion in 2020, with a slider to focus on earlier decades. |

## Photos

6 of 6 subjects got a picture (100%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| budapest | Fisherman's Bastion (wikipedia); Széchenyi Chain Bridge (wikipedia); Hungarian Parliament Building (wikipedia); Széchenyi Thermal Bath (web); Gellért Hill (wikipedia) |  |
| animal | capybara (wikipedia) |  |
