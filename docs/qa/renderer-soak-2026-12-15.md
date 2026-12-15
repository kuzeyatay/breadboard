# Long renderer comparison

15 December 2026 · Windows · 26 tabs · Isolated profiles

The [earlier renderer trials](renderer-combinations-2026-12-15.md) measured one minute of reading. The long version lets the normal idle policy run for 30 minutes. It measures private bytes and first clicks after returning to all 26 destinations. No experimental renderer settings apply to the installed app.

## Result on the rebuilt QA dashboard

The [matched pair](renderer-soak-2026-12-15.json) saved **31.0% after revisits** and **18.8% after 30 minutes idle**. The first click and first correct pixel each took about twice as long at p95. This trial used the staged desktop and dashboard. The [later development app measurements and Settings decision](development-renderers-2026-12-15.md) determined the default.

| Renderer and graphics private commit | Ordinary, MiB | Trial, MiB | Reduction |
| --- | ---: | ---: | ---: |
| 1 minute | 3,218 | 2,284 | 29.0% |
| 15 minutes | 2,635 | 2,124 | 19.4% |
| 30 minutes | 2,647 | 2,148 | 18.8% |
| All 26 revisited | 4,500 | 3,106 | 31.0% |
| 50 repeated switches | 3,755 | 2,775 | 26.1% |
| Window restored | 3,888 | 2,864 | 26.3% |

During idle the ordinary process count fell from 36 to 27. The trial stayed at 13 renderers, then rose to 18 on return. At minute 30 the trial saved 541 MiB in renderers while graphics commit rose by 43 MiB. It would have needed another 296 MiB to save 30% overall at that point. Whole-tree CPU over minutes 15 to 30 rose from 19.78 to 20.78 CPU seconds per minute.

| Repeated Garden selections | Ordinary | Trial |
| --- | ---: | ---: |
| First click median / p95, ms | 22.4 / 31.2 | 31.0 / 64.7 |
| First matching pixel p95, ms | 32.9 | 66.9 |
| Through pixel and click p95, ms | 45.5 | 105.0 |
| Outgoing / unexpected marker samples | 1 / 0 | 0 / 0 |

All 50 repeated clicks, 20 pixel probes and nine site clicks passed in each launch. Nine unprotected documents reloaded in the control and ten in the trial. Two trial destinations reloaded where the same control destinations stayed live. One control destination reloaded where the trial stayed live. The slowest website return increased from 571 to 1,910 ms and the slowest Terminal return from 203 to 2,645 ms. These are individual slow returns in one pair. All nine protected tabs survived. The runner verified every returned document again after the pixel probes.

## Comparisons

Run each row in a fresh profile with the **same verified build**. Use the ordinary defaults as the reference for a renderer trial. Comparing a renderer trial directly with rollback would also change runtime and client settings.

| Use | `BREADBOARD_QA_RESIDENCY` | `BREADBOARD_QA_CHROMIUM_PRESSURE` |
| --- | --- | --- |
| App rollback | rollback | limit-control |
| App defaults and renderer reference | defaults | limit-control |
| Six requested, low-memory device, smaller heaps | defaults | limit-six-small-heap-low-end |
| Six requested, low-memory device | defaults | limit-six-low-end |
| Twelve requested, low-memory device | defaults | limit-low-end |

The last three rows are separate options. Requested process limits are soft. The [launcher](../../qa/electron/specs/investigation/tab-residency.spec.ts) checks Chromium's actual command line. It neither sends memory pressure notifications nor changes Windows memory pressure. Both app configurations include the [page control changes](page-tab-updates-2026-12-15.md). Rollback selects separate tab event listeners, fixed CAD polling and the existing runtime, Recall, sidebar and Glass rollback flags. Defaults select the shared listener, on-demand CAD polling for blank guests and normal runtime settings.

## Staged build

Use the staged standalone build compiled with `NEXT_PUBLIC_BREADBOARD_SHARE_TAB_EVENTS=qa` and a matching QA shell containing the blank-page timer change. [Verify the server modules](standalone-chunks-2026-12-15.md) before launching. Set `BREADBOARD_QA_RESIDENCY_ROOT` and `BREADBOARD_QA_RESIDENCY_SHELL` to that stage and shell. Leave all short-run options unset, including the tab-event override. In each profile use one row of the table.

```powershell
$env:BREADBOARD_QA_RESIDENCY_SCENARIO = "soak"
$env:BREADBOARD_QA_RESIDENCY_TABS = "26"
$env:BREADBOARD_QA_DEFAULT_KEEP = "0"
$env:BREADBOARD_QA_RESIDENCY = "defaults"
$env:BREADBOARD_QA_CHROMIUM_PRESSURE = "limit-control"
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
```

Pass a new output path and two recorded JSON files in reference then candidate order to `node qa/electron/summarize-residency.mjs`. For the app comparison use rollback then defaults. For a renderer comparison use defaults then one of the last three rows.

## Development app

The [development app results](development-renderers-2026-12-15.md) cover the ordinary repo build. In this pair the combined reduction was 24.4% after 30 minutes idle and 34.6% after revisiting every tab.

Use the [development executable](../../desktop/scripts/dev-electron-binary.mjs) in this checkout, the ordinary compiled desktop and the [verified development dashboard](standalone-chunks-2026-12-15.md#repository-development-dashboard). In a fresh shell, set `$env:BREADBOARD_QA_REPO_DESKTOP = "1"` and use the same commands above. Leave both residency paths unset. Use defaults in both launches, first with `limit-control` and then with the candidate. Keep the existing dashboard's page event behavior in both. The [launcher](../../qa/electron/launch-breadboard.ts) requires a disposable QA profile. The test checks the actual app path, executable and user data directory before measuring. External services and personal data are excluded.

## Liquid Glass

Measure the same switch combination separately with hardware compositing. Each of five matched pairs uses two fresh Electron launches. The [recorder](../../dashboard/scripts/glass/record.mjs) checks the active switches, graphics support and color ramp. Both themes use the same WebGL dimensions, scene phase and rendering settings. The [comparison](../../dashboard/scripts/glass/timing.mjs) checks frame presentation, input, missed refreshes and hidden work.

```powershell
node dashboard/scripts/glass/run.mjs .tmp/glass-renderers.json --unified --warmup --renderer-trial=limit-six-small-heap-low-end --strict
```

## What qualifies

The [summarizer](../../qa/electron/summarize-residency.mjs) checks the active Garden and protected document counts during idle, the full workload on return, browser partition separation, hardware graphics, all 30 one-minute intervals, 50 verified first clicks and 20 pixel probes. The launcher checks all nine Gardens' subscriptions, releases artificial focus on all 25 background fixtures and checks document identities again after the pixel probes. An eligible tab may reload during the initial return pass. Record those waits and extra reloads separately. A protected tab reloading fails the run.

On the nine local websites, [the input probe](../../qa/electron/residency.ts) records the first click separately from finding a button. It verifies the current document and hit target, sends one mouse press and release, and requires a trusted event, focus and a changed label. The initial isolated Electron check accepted nine initial and nine post-reload clicks. It rejected all nine stale document identities and all nine buttons with pointer events disabled. These functional checks have no tab-switch latency result.

The revised memory target is approximately 30% lower combined renderer and GPU private bytes on the development app. Report the exact reduction at minutes 15 and 30 and after all revisits. The earlier allowance to double first-click p95 applies only at 40% savings at **each** checkpoint. The calculation uses whole bytes. The allowance does not cover slower visible presentation, incorrect pixels, lost state or slower returns to unloaded pages. Physical input, Liquid Glass and packaged comparisons need separate evidence.

The [fixture checks](../../qa/electron/residency.test.mjs) cover these comparisons. A passing fixture is not a measured reduction.
