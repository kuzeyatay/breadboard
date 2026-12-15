# Five rounds of opening and closing tabs

14 December 2026 · Windows · Electron 43.8.10 · hardware graphics · 60 Hz at 125%

**All 125 closed documents were gone when checked.** The app returned to 11 renderers and 45 total processes every time. With 26 tabs open, combined renderer and GPU commit changed by just 2.16 MiB from the second pass to the fifth. The equivalent increase after closing was 26.20 MiB. Neither grew on every pass. Closing tabs removes work and does not count towards the 40% saving for 26 usable tabs.

## Results

The [aggregate measurements](tab-cycles-2026-12-14.json) include one warmup pass and four measured passes. Both commit columns sum renderer and GPU private bytes. The last three columns cover the whole tree after closing all but the controller. CPU is measured in seconds per minute. Click p95 covers the 50 consecutive switches per pass.

| Pass | 26 tabs, MiB | One tab, MiB | Click p95, ms | Handles | CPU | Requests |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 3,505 | 1,284 | 35.8 | 14,760 | 16.65 | 148 |
| 2 | 3,627 | 1,333 | 32.3 | 14,734 | 17.66 | 145 |
| 3 | 3,580 | 1,338 | 31.5 | 14,750 | 17.71 | 166 |
| 4 | 3,612 | 1,377 | 35.9 | 14,755 | 21.08 | 161 |
| 5 | 3,629 | 1,359 | 33.8 | 14,761 | 21.50 | 173 |

All 130 ordered returns, 45 Garden composer clicks and 250 alternating clicks succeeded. The nine Garden returns per pass include the full document readiness check. The slowest of these took 248.2 ms. The slowest of the 250 alternating clicks took 209.5 ms. This single run has no control for latency.

## What remained

- All five open samples had 36 renderers and 70 total processes. From pass two to five, whole-tree commit rose 24.03 MiB with all tabs open and 44.83 MiB after closing. Private working set rose 16.03 and 14.69 MiB respectively.
- Across those same closed samples, renderer commit rose 6.33 MiB and GPU commit rose 19.87 MiB. Dedicated GPU memory fell 13.32 MiB while shared GPU memory rose 19.41 MiB. These GPU counters are measured separately. The preloaded home page fluctuated from 117 to 146 MiB. Voice helper commit grew on every pass, from 62.50 MiB in warmup to 71.38 MiB at the end.
- **Closed handle counts and CPU rose on every measured pass.** Handles rose by 27 in the tree. The Electron main process alone rose by 35, peaking on the fourth pass. The final tree count was one handle above warmup. CPU rose by 3.84 seconds per minute. The non-Electron group went from 5.2 to 9.2 seconds across those two intervals. A longer run with service-level attribution would help separate recurring work and caches from leaks.

The sampling call took 323–402 ms at nine of the ten settled checkpoints. The third open sample took 6,716 ms, extending that interval to 66.75 seconds. CPU uses actual elapsed time and matched processes. Eight processes entered and eight exited during the third closed interval. Short-lived work can escape this accounting. Request counts cover the measured interval without time adjustment.

The disposable accounts logged 41 unavailable transcription responses, five failed crumbs requests, two unauthorized voice startup responses and 14 missing favicons. No monitored recommendation or agency request failed. The figures apply to this fixture and the staged build, which predates the inbox and navigation lookup changes.

## Method

The [five-cycle driver](../../qa/electron/residency-cycles.ts) kept one Garden open as the controller in a disposable Windows profile. Each pass opened the same 25 additional destinations to reach nine empty Gardens, four local 64-page PDFs, two Terminals, Plan, Settings and nine local sites. It applied the same nine explicit keep-loaded choices. No engine experiment was active. The app ran with hardware graphics on the same standalone build as the [pressure comparison](renderer-pressure-2026-12-14.md).

Each cycle revisited all 26 documents and clicked each Garden's actual composer. The driver switched between two Gardens another 50 times, checked the first trusted click each time, returned to the controller and waited a minute. It closed only the 25 generated tabs, waited a further minute and checked all previous WebContents IDs for a surviving document. The original controller had to keep the same document. New tabs had to use fresh IDs. The input driver used Electron events, without taking over the physical pointer. The test did not simulate an automatic unload.

The [analysis](../../qa/electron/summarize-residency.mjs) treats the first pass as warmup and compares identical checkpoints from passes two to five. It reconciles private bytes, process counts and handle counts against the entire sampled tree, checks actual interval durations and keeps the breakdown by role. A rise every cycle flags an area for further inspection. Runtime services and GPU pools can vary independently of the tabs. Five passes cannot establish the behavior of a full workday or prove the absence of a leak.

## Reproduction

Use the [standalone copy and fixed shell](garden-binding-2026-12-14.md#method-and-reproduction) with a new test profile and the optional renderer, pressure, workspace and heap switches unset.

```powershell
$env:BREADBOARD_QA_RESIDENCY='defaults'
$env:BREADBOARD_QA_RESIDENCY_SCENARIO='cycles'
$env:BREADBOARD_QA_RESIDENCY_TABS='26'
$env:BREADBOARD_QA_DEFAULT_KEEP='0'
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
```

Pass a new output file and the single raw report to `node qa/electron/summarize-residency.mjs`.
