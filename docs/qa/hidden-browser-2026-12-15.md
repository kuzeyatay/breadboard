# Hidden browser controls during Garden switches

15 December 2026 · Electron 43.8.10 · 60 Hz at 125% · hardware compositing, WebGL and rasterization

**Keep the filter off.** Avoiding redundant updates to the hidden browser controls reduced their message count from 102 to eight per 100 switches. With normal renderer assignment, CPU rose 7.5% and first-click p95 increased by 10.1 ms. With shared renderers, CPU fell 2.7% and first-click p95 increased by 13.1 ms. Both configurations took longer to show the first correct pixel at p95.

| Pooled by policy within a single window | Normal | Normal filtered | Shared | Shared filtered |
| --- | ---: | ---: | ---: | ---: |
| Updates sent to the browser controls | 102 | 8 | 102 | 8 |
| Updates skipped | 0 | 96 | 0 | 96 |
| Tree CPU seconds over 100 switches | 35.344 | 38.000 | 58.344 | 56.797 |
| First click median / p95, ms | 24.4 / 35.1 | 25.2 / 45.2 | 35.7 / 54.1 | 35.9 / 67.2 |
| First correct pixel p95, ms | 35.1 | 38.7 | 59.3 | 65.7 |
| Through pixel and click p95, ms | 47.6 | 47.9 | 76.5 | 85.2 |
| Website return median / p95, ms | 19.4 / 27.8 | 16.6 / 29.7 | 22.7 / 63.2 | 26.5 / 48.7 |
| Outgoing / unexpected marker samples | 2 / 0 | 1 / 0 | 0 / 0 | 0 / 0 |

## Within-window comparison

The [normal run](hidden-browser-normal-2026-12-15.json) kept 36 renderers. The [shared run](hidden-browser-shared-2026-12-15.json) kept 16 under the soft limit of six with the smaller heap and low-memory policy. In the shared run one Garden shared the driver's process. The two targets were in separate processes. Only compare conditions within a launch. The earlier [switch timing](switch-timing-2026-12-15.md) used different process assignments.

The [fixture](../../qa/electron/residency-hidden-browser.ts) used the same 26 documents for four blocks in each launch. Filtering was off, on, on, then off. Each block used 50 alternating Garden switches with trusted first clicks and 125 ms between them. CPU covers those switches and pauses. A separate set of 20 switches checked the composited window marker and clicked the selected Garden. All nine local sites were then selected in turn. Each return required the expected active and presented IDs, exactly one corresponding unhidden control pane, the original document and its button. All 72 returns passed. The [summarizer](../../qa/electron/summarize-residency.mjs) checks the block order, renderer groups, sample counts and CPU intervals. It ranks the pooled observations directly. For 18 site returns the p95 is the maximum.

Individual blocks varied. For example, with normal processes the two filtered first-click p95s were 45.5 and 30.9 ms. Combined renderer and GPU private commit immediately after each normal block was 3,787, 3,731, 3,846 and 3,914 MiB. The shared figures were 2,519, 2,529, 2,531 and 2,481 MiB. This short comparison cannot establish sustained savings.

## Behavior and reproduction

The [desktop experiment](../../desktop/src/main/tab-manager.ts) uses `BREADBOARD_FILTER_HIDDEN_BROWSER=1`. Its default is off. It considers only the shared browser controls, with no visible notification region, a single foreground app page and no pending presentation. It compares a digest of the rest of the state, including all tab entries, plus the browser document generation. It forwards changes to the site, visibility, owner, focus and presentation status. The [tests](../../desktop/tests/tab-idle-check.test.ts) exercise reveal, split visibility, caller handoff, failed presentation, reload and rollback.

Use the [timing setup](switch-timing-2026-12-15.md#reproduction-and-limits) with a fresh staged shell containing the experiment. Keep the same standalone dashboard in both launches and set `BREADBOARD_QA_HIDDEN_BROWSER=1`. The QA probe toggles the setting after the initial timing and graphics checks, then restores it. Run the summarizer separately on each report. Only the added browser blocks measure the filter. The dashboard used here predates the [page control changes](page-tab-updates-2026-12-15.md).
