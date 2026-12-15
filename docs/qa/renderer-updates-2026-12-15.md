# Tab updates and renderer contention

15 December 2026 · Windows · Electron 43.8.10 · Chromium 150.0.7871.250 · 60 Hz at 125%

**Keep process sharing and background suppression off.** Suppressing redundant sends reduced CPU during 50 switches by 32.8% compared with the same aggressive sharing policy. It still used 7.9% more CPU for those switches than normal placement. The combined policy saved 36.89% of settled renderer and GPU commit. First-click p95 was 128.9 ms, four times the control's 32.2 ms.

A [separate dashboard optimization](#sharing-an-update-inside-a-page) is enabled in source. It reduced renderer CPU for delivering one batch of updates to five readers by about 70% in two isolated benchmarks. In [two later whole-app pairs](tab-events-2026-12-15.md), first-click p95 improved and total CPU time across 100 switches was nearly unchanged.

## Memory and switching with 26 live tabs

The shared configurations use the low-memory device policy and process per site together. All memory values are MiB. The first three rows use the sum of unique renderer and GPU private bytes. Settled readings are a minute after switching.

| Measurement | Normal | Shared | Shared with duplicate updates skipped |
| --- | ---: | ---: | ---: |
| Reading | 3,471 | 2,276 | 2,268 |
| After revisiting all tabs | 4,305 | 2,672 | 2,703 |
| Settled | 3,594 | 2,283 | 2,268 |
| Settled saving | — | 36.47% | 36.89% |
| Settled renderer / GPU commit | 2,482 / 1,111 | 1,153 / 1,130 | 1,159 / 1,109 |
| Settled tree commit / private RAM | 6,423 / 4,548 | 5,122 / 3,365 | 5,105 / 3,476 |
| Separate dedicated / shared GPU usage | 100 / 694 | 79 / 627 | 48 / 661 |
| Renderers | 36 | 7 | 7 |
| Reading CPU seconds per minute | 25.25 | 25.78 | 25.57 |
| Direct / delayed sends | 358 / 752 | 358 / 767 | 358 / 51 |
| CPU seconds for 50 switches | 10.547 | 16.938 | 11.375 |
| Wall seconds for 50 switches | 7.832 | 9.609 | 9.380 |
| Click p50 / p95 / max, ms | 14.3 / 32.2 / 114.3 | 39.1 / 145.5 / 224.7 | 40.3 / 128.9 / 175.2 |
| Correct pixel p95, ms | 38.0 | 73.5 | 72.1 |
| Matching pixel through click p95, ms | 50.1 | 111.2 | 75.7 |

The two shared runs had matching role groups at every checkpoint. The same two Gardens shared a renderer in both. The change removed 716 of 767 delayed sends and 5.56 CPU seconds. Shared renderer CPU fell from 9.64 to 6.55 seconds. Other processes also varied, so attributing the full change to the reduced message count would overstate the evidence. Both shared runs had 51 background flushes. The normal run had 50. No processes entered or left the measured tree during the 50 switches. The pixel test saw no unexpected or outgoing colors.

The combined setting missed the 40% target by 186 MiB during reading, 120 MiB after revisits and 112 MiB after settling. The GPU process contributed just 2 MiB of the 1,326 MiB settled saving. The doubled first-click allowance was unavailable. Even twice the control p95 would be 64.4 ms. These results did not justify the longer soak, physical click or Liquid Glass tests for this combination.

The longest Windows sample in the ordinary shared run took 6.87 seconds at the settled checkpoint, after the click measurements. All other samples took under a second. Only the normal run recorded process turnover in its reading interval. Optional fixture services logged nine unavailable transcription responses, two unauthorized voice requests, a crumbs error and two or three missing favicons per run. One shared run logged an extra speech service error. The monitored recommendations and agency endpoints passed in all runs.

## Sharing an update inside a page

A separate dashboard change lets the tab strip, foreground streams, notification visibility, toast regions, clap controls and voice display listen through one [subscription per desktop bridge](../../dashboard/src/lib/desktop-tab-events.ts). The readers still run synchronously. An update from an old bridge cannot reach new subscribers. Each registration has its own cleanup. The last cleanup detaches the preload listener. The helper holds no tab snapshot between updates. Build with `NEXT_PUBLIC_BREADBOARD_SHARE_TAB_EVENTS=0` to restore one bridge registration per reader.

Electron's [context bridge](https://www.electronjs.org/docs/latest/api/context-bridge) copies arguments passed between the preload and page. The [test](../../dashboard/scripts/measure-tab-events.mjs) uses Breadboard's actual [preload](../../desktop/src/preload/preload.ts) and one isolated Electron renderer, a generated 26-tab state, five readers and 120 consecutive updates per batch. It warms both configurations and reverses the order on alternate pairs. All five readers must receive every update in order. Renderer CPU comes from the difference between two [cumulative CPU readings](https://www.electronjs.org/docs/latest/api/structures/cpu-usage). Wall time includes the send loop and the completion acknowledgement.

| Median batch results | Renderer CPU, separate / shared | Elapsed, separate / shared |
| --- | ---: | ---: |
| [First ten pairs](tab-events-2026-12-15.json) | 29.81 / 8.88 ms | 28.60 / 7.83 ms |
| [Ten pairs counting callbacks across the bridge](tab-events-checked-2026-12-15.json) | 30.94 / 9.38 ms | 29.10 / 8.11 ms |

The shared path used less CPU and less wall time in all 20 pairs. The repeat added an explicit counter to each registered callback and verified 600 bridge calls per control batch and 120 per shared batch. In both paths the five readers received all 600 notifications in order.

The benchmark isolates copying and dispatch. It does not time the real dashboard components or a physical click. The number of readers varies across pages and features. A page with one subscriber already crosses the bridge only once. The staged dashboard in the 26-tab measurements predates this new subscription change. Its CPU savings cannot be added to the 26-tab results.

```powershell
node dashboard/scripts/measure-tab-events.mjs .tmp/new-tab-event-report.json
```

## Method and limitations

All three [standalone sessions](renderer-updates-2026-12-15.json) used one build, hardware compositing, WebGL and GPU rasterization. Each opened nine Gardens, four local 64-page PDFs, two Terminals, Plan, Settings and nine local sites. Nine tabs were protected. The driver verified browser partitions and all 26 original documents. The participants in the 50 consecutive switches were two protected Gardens. Each accepted a synthetic click. The separate pixel test checked 20 switches per run at the window shell. The desktop pointer was untouched.

The [QA counter](../../qa/electron/residency-broadcasts.ts) temporarily wraps the tab manager's send and delayed flush methods only for those 50 switches. It counts attempts without recording messages, identifiers or tab content. Direct sends include the window shell and visible pages. A send is counted as background work only inside a delayed flush. CPU is the sum of process CPU deltas over the entire interval, including fixture calls and the 125 ms pause after each switch. The Windows sampler checks process creation times to avoid counting a recycled PID. The reading interval is separate.

The first development attempt to suppress duplicates [filtered out](../../desktop/src/main/tab-manager.ts) the confirmation requested by an already hidden page. The driver timed out while opening the third tab. The corrected logic remembers the requesting WebContents weakly and continues sending updates until presentation completes or fails. The [regression test](../../desktop/tests/tab-idle-check.test.ts) checks repeated pending updates, success, failure and a subsequent unrelated switch. The corrected build ran with suppression first, then ordinary sends with the same sharing policy, then normal process placement. None of the earlier development runs enter this comparison.

The sharing policy combines Chromium's low-memory device switch and process-per-site switch. See the [earlier measurements and isolation limits](renderer-pressure-2026-12-14.md#process-reuse-with-26-live-tabs). In the shared runs, the two frequently switched pages competed with 20 other documents and helpers. A failure in that renderer could affect all 22. The nine site fixtures use the same local origin and share a separate renderer. Real sites may have less opportunity for reuse. One run per condition cannot separate regular variation from a lasting improvement.

## Reproduction

The focused checks included 48 dashboard tests with sharing enabled and the 44 existing checks again with it disabled. All 15 targeted browser checks passed across runs, including notification visibility, tab recovery and gesture controls. The audio fixture needed its imported fonts bundled and one selector updated for the existing field label. The desktop suite ran 16 checks in each background-update mode, including a stalled PDF and real Electron open, switch, close and reopen actions. The residency analysis passed 18 tests. These checks cover the source changes separately. A fresh standalone and packaged comparison with both the current dashboard and shell is still required.

Use the [staged 26-tab setup](tiles-2026-12-14.md#reproduction) with `BREADBOARD_QA_RESIDENCY_SCENARIO=graphics-return` and no tile, heap or other experimental flags. Run the [residency spec](../../qa/electron/specs/investigation/tab-residency.spec.ts) in separate profiles.

| Run order | BREADBOARD_QA_CHROMIUM_PRESSURE | BREADBOARD_QA_BROADCASTS |
| --- | --- | --- |
| 1 | site-low-end | 1 |
| 2 | site-low-end | 0 |
| 3 | limit-control | 0 |

Pass a new destination and the three reports in order 3, 2, 1 to [the summarizer](../../qa/electron/summarize-residency.mjs). Both memory comparisons use the normal placement control. The incremental results compare the two shared runs with each other.
