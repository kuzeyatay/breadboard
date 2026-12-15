# Sharing complete Garden workspaces

14 December 2026 · Windows · Electron 43.8.10 · hardware compositing · 60 Hz at 125%

**These trials cover empty private Gardens only.** Each run included a constant controller Garden plus two or eight test Gardens. No PDF viewers, Terminal tabs, websites or explicit keep-loaded choices were part of these runs. The 40% goal concerns the [full 26-tab workload](rebuilt-residency-2026-12-14.md). The doubled first-click allowance applies only after that workload meets the memory target.

The [direct binding follow-up](garden-binding-2026-12-14.md) compares keeping components mounted, pausing their effects and creating a fresh component. It also measures the cost of sharing seven protected Gardens in the mixed workload.

## Eight workspaces

Combined commit is the sum of renderer and GPU process private bytes. Savings use the matching resident control. Measurements are 15 seconds after opening, 15 seconds after revisiting, immediately after 50 more selections and 60 seconds later.

| Strategy | After opening | After revisits | After switching | After 60 s | Combined MiB after 60 s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Separate tabs, first control | — | — | — | — | 1,864 |
| [One pane, replace route](garden-workspaces-eight-2026-12-14.json) | 42.9% | 41.4% | 33.1% | 41.4% | 1,093 |
| [One pane, mounted frames](garden-workspaces-frames-2026-12-14.json) | 20.9% | 16.3% | 13.9% | 19.8% | 1,496 |
| [Two panes, retain recent Gardens](garden-workspaces-recent-2026-12-14.json) | 35.5% | 32.6% | 27.8% | 34.3% | 1,224 |
| [Separate tabs, second control](garden-workspaces-repeat-2026-12-14.json) | — | — | — | — | 1,902 |
| [One pane, navigation history](garden-workspaces-history-2026-12-14.json) | 40.9% | 41.2% | 32.5% | 39.97% | 1,142 |

The [second comparison](garden-workspaces-repeat-2026-12-14.json) uses the **same** two-pane trial with a new control. Changing the control moved its settled saving from 34.3% to 35.6%. This measures baseline variation. It adds no new trial samples.

## First clicks and background cost

The timer starts when the driver selects a target. It stops after the first trusted Electron mouse input focuses the live composer in the correct Garden. Each row has eight ordered revisits and 50 subsequent selections alternating between the first two Gardens. With eight samples the nearest-rank p95 is the slowest revisit. Requests are app-wide counts through the alternating series, including background traffic. CPU is seconds of process-tree CPU in the following minute. Commit and private working set in the last column cover the entire tree.

| Strategy | Revisit p95, ms | Alternating median / p95, ms | Requests | CPU seconds/min | Commit / RAM, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Separate tabs, first control | 132.9 | 20.0 / 36.8 | 49 | 22.35 | 4,543 / 2,905 |
| Replace route | 139.0 | 107.4 / 115.0 | 1,032 | 23.88 | 3,891 / 2,334 |
| Mounted frames | 171.4 | 23.1 / 31.6 | 479 | 35.23 | 4,287 / 2,687 |
| Two recent Gardens | 165.7 | 19.9 / 36.2 | 93 | 28.18 | 3,997 / 2,409 |
| Separate tabs, second control | 123.8 | 20.8 / 38.1 | 62 | 21.07 | 4,786 / 3,073 |
| Navigation history | 1,288.3 | 109.4 / 122.8 | 1,032 | 21.48 | 3,933 / 2,385 |

The first history revisit needed 1,248.2 ms to present the correct composer and 1,288.3 ms through the click. The other seven took 109.7–112.9 ms through the click. Repeated history selections exceeded even twice the second control p95 of 38.1 ms. The raw settled reduction of 39.97% also falls short of 40%. The route replacement trial passed 40% after settling, but 115 ms exceeded twice the first control p95 of 36.8 ms.

The two-pane p95 hides the cost of leaving the recently used pair. The first two selections after the eight revisits required changing the Garden in a pane. They took 160.3 and 168.0 ms. The following 48 resident selections had a 25.0 ms p95. All eight ordered revisits required changing a pane, with a median of 142.1 ms versus 74.2 ms in the first control. Report both cases separately. Process starts and exits occurred in some samples, so use the CPU readings as warnings to investigate, without treating them as stable effects.

In the [two-workspace pilot](garden-workspaces-two-2026-12-14.json), replacing the route raised alternating first-click p95 from 24.7 to 152.9 ms. Combined commit was 3.8% higher immediately after switching and 8.4% lower after a minute. Requests increased from 44 to 1,028.

## How the trials work

The [fixture](../../qa/electron/workspace-residency.ts) uses the same standalone dashboard, desktop and hardware settings in isolated profiles. It opens each destination once, revisits every one in order, then alternates with 125 ms between interactions. A successful input requires a hit-testable textbox with React handlers, matching owner, Garden identity, slug and document lifetime. The controller and helper population stay fixed. Only aggregate observations leave the disposable fixture.

- **Resident** uses a normal desktop guest for each Garden.
- **Route** selects a Garden through the running Next router in a single guest. The fixture uses a debugging interface and waits for the selected workspace to become interactive.
- **Frames** mounts each additional same-owner workspace in the original guest. Inactive child frames are hidden and inert. Hidden work and the underlying parent can still consume resources.
- **Recent** keeps two normal guests and changes the least recently used guest on a miss. It checks the destination while the previous selection remains visible and again after the shell reveals it.
- **History** adds an entry on deliberate first selection and then traverses an existing same-document entry for the requested Garden. Both history and frame trials query the current owner's private list before revealing a cached destination.

The route trial ran before its control for two workspaces. For eight, the order was resident, route, frames, recent, resident again and history. The driver gained frame visibility, identity and replacement checks during the series. The product build stayed fixed. These variants do not implement per-tab shell history, individual desktop bridges or split panes. They do not measure displayed pixels, physical pointer input, Liquid Glass, hidden state changes, edit recovery, access revocation or crash recovery. Empty workspace results cannot establish behavior for populated Gardens. Keep the existing desktop behavior.

## Reproduction

Use the [standalone setup](rebuilt-residency-2026-12-14.md) with an isolated Windows profile, the same built shell and a fresh fixture owner in each run. Run one case at a time. For two test Gardens set the tab count to 3 and omit the recent case.

```powershell
$env:BREADBOARD_QA_RESIDENCY='defaults'
$env:BREADBOARD_QA_RESIDENCY_SCENARIO='workspace'
$env:BREADBOARD_QA_RESIDENCY_TABS='9'
$env:BREADBOARD_QA_DEFAULT_KEEP='1'
foreach ($mode in @('resident','route','frames','recent','resident','history')) {
  $env:BREADBOARD_QA_WORKSPACE=$mode
  node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
  if ($LASTEXITCODE -ne 0) { throw 'Incomplete workspace trial' }
}
```

Pass a new output file, the resident report and the trial report in that order to [the summarizer](../../qa/electron/summarize-residency.mjs). It checks the build, display, helper counts, renderer counts, selection order, replacement pattern and settling intervals.
