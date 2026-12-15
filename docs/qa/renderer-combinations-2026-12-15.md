# Small JavaScript heaps and fewer tab updates · 15 December 2026

**Leave these policies off.** The control's first-click p95 was 31.4 ms. All three experiments exceeded even twice that time, 62.8 ms. None reached 40% lower combined renderer and graphics commit at all three short checkpoints. Loading alone looked promising. Six with fewer sends started 39.45% lower, then saved 30.31% during reading, 34.00% after all 26 revisits and 34.28% after settling. That left a gap of 319, 251 and 202 MiB respectively.

The requested process count is a soft limit. Six with fewer sends left 13 renderers, including a group with seven Gardens and browser chrome. Four with fewer sends left 16. The two alternating Gardens used separate processes in the first case and one process in the second. Both configurations cut background sends by 701 compared with ordinary placement, but whole-tree CPU during 50 switches was 20.7% and 15.4% higher respectively.

| Measurement | Control | Six | Six, fewer sends | Four, fewer sends |
| --- | ---: | ---: | ---: | ---: |
| Renderers after settling | 36 | 12 | 13 | 16 |
| Largest group of pages or helpers | 1 | 8 | 8 | 5 |
| Loaded, MiB | 4,627 | 2,926 | 2,802 | 3,075 |
| Reading, MiB | 3,288 | 2,301 | 2,291 | 2,441 |
| Revisited all tabs, MiB | 4,192 | 2,842 | 2,767 | 2,823 |
| 60 seconds after switching, MiB | 3,539 | 2,307 | 2,326 | 2,442 |
| Saving after settling | — | 34.82% | 34.28% | 30.98% |
| Renderer commit after settling, MiB | 2,436 | 1,407 | 1,399 | 1,573 |
| GPU commit after settling, MiB | 1,103 | 899 | 927 | 869 |
| Whole tree commit after settling, MiB | 6,380 | 5,156 | 5,194 | 5,287 |
| Whole tree private RAM after settling, MiB | 4,493 | 3,349 | 3,342 | 3,456 |
| Restored, MiB | 3,695 | 2,553 | 2,486 | 2,683 |
| First click p50 / p95 / max, ms | 23.1 / 31.4 / 132.5 | 35.8 / 66.4 / 139.5 | 29.6 / 78.7 / 124 | 45.7 / 72.1 / 121 |
| First correct pixel p95, ms | 35.1 | 55.2 | 62.4 | 47.5 |
| Through marker click p95, ms | 44.3 | 65.3 | 101.2 | 71.8 |
| Outgoing / unexpected samples | 2 / 0 | 0 / 0 | 1 / 0 | 2 / 0 |
| Garden revisit through click p95, ms | 187 | 233 | 195 | 183 |
| Slower of two Terminal returns, ms | 214 | 315 | 245 | 220 |
| Reading CPU seconds per minute | 24.334 | 22.362 | 24.285 | 25.669 |
| CPU seconds over 50 switches | 19.203 | 30.578 | 23.172 | 22.156 |
| Immediate / background sends | 358 / 752 | 326 / 752 | 358 / 51 | 358 / 51 |
| Alternating Gardens shared a renderer | No | No | No | Yes |

With ordinary message delivery, the six-process request left 12 renderers. Compared with that run, skipping unrelated messages reduced switch CPU from 30.578 to 23.172 seconds, a 24.2% difference. First-click p95 moved from 66.4 to 78.7 ms. The two launches differed in process grouping, so these changes cannot be attributed entirely to message delivery. Neither passed the memory or latency requirements. The setup for ordinary delivery also waited 5.35 seconds for an available guest at one initial open, outside the return measurements.

All four launches kept 26 original documents and nine explicit keep-loaded choices. All 25 embedded pages returned at their original dimensions and all nine sites kept their scroll position. There were no unexpected marker samples. The monitored recommendations and agency endpoints passed. Each launch received nine unavailable transcription responses, two unauthenticated voice responses and two to four missing favicons.

## Where the first-click wait changed

The [presentation timer](../../qa/electron/residency.ts#L98) starts in the first Garden when it issues the tab command. It ends when that same page observes the requested tab as active, presented and no longer pending. The [outer timer](../../qa/electron/specs/investigation/tab-residency.spec.ts#L655) also covers the automation calls, locating the correct input, dispatching the click and checking focus. For each of the 200 switches the [summarizer](../../qa/electron/summarize-residency.mjs) subtracts the matching presentation interval before ranking the remainder. The first two switches in each run are included. The full outer time still determines eligibility.

| Median / p95 in ms | Control | Six | Six, fewer sends | Four, fewer sends |
| --- | ---: | ---: | ---: | ---: |
| Until the first Garden observes presentation | 2.8 / 4.3 | 20.8 / 40.4 | 16.3 / 30.8 | 6.7 / 11.9 |
| Outside that interval | 19.9 / 22.9 | 14.9 / 35.9 | 12.2 / 19.1 | 38.7 / 50.5 |
| Full first click | 23.1 / 31.4 | 35.8 / 66.4 | 29.6 / 78.7 | 45.7 / 72.1 |

Both six-process requests took longer to confirm presentation. With four requested processes, more of the delay lay outside that interval. The two parts can peak on different switches, so adding their p95s gives a misleading total. In the ordinary six run the 66.4 ms switch itself included 24.5 ms to observe presentation and 41.9 ms outside. This measurement includes waiting for the background Garden to process the reply. It cannot isolate the time spent in the tab manager.

The [next matched pair](switch-timing-2026-12-15.md) measured synchronous activation, selection, input lookup and click confirmation separately. The two selected Gardens and the background driver shared one renderer in that trial.

## Method

The [runner](../../qa/electron/specs/investigation/tab-residency.spec.ts) opened 26 independent shell tabs. It waited for prepared guests during initial setup only and used the [guest layout checks](guest-layout-2026-12-15.md#method) without any CSS changes. Every run used ordinary display scale and quality, hardware compositing, WebGL and rasterization at 60 Hz and 125%. All launches used the same staged shell and [standalone dashboard with shared callbacks and five repaired modules](tab-events-2026-12-15.md#a-missing-server-module). These runs predate the dashboard changes to upload recovery, Garden document refresh and notification storage reads.

The [new policies](../../qa/electron/renderer-policy.cjs) combine a soft process limit with Chromium's low-memory device policy and V8's smaller heap setting. The optional [coalescing of background sends](renderer-updates-2026-12-15.md) skips redundant state messages to unrelated hidden pages. The [comparison](../../qa/electron/summarize-residency.mjs) verifies browser flags, the shared listener in each of nine Gardens, foreground send counts, the membership of each renderer and the identities of the original pages. It rejects a website sharing a renderer with an application or unknown page. It also checks for differing hidden guest counts and tracks any empty, resized or scrolled returns.

All memory totals use Windows private bytes, counting each renderer and GPU process once. The driver measured 50 synthetic Garden composer clicks and 20 separate probes of the actual shell pixel followed by another click. Pixel samples can miss frames. A single short comparison can reject a setting but cannot establish a lasting benefit, qualify the 2× allowance, or establish parity for physical clicks, other sites, recovery, packaged builds or Liquid Glass.

## Reproduce

Use the [shared callback launch settings](tab-events-2026-12-15.md#repeating-the-comparison) with a fresh disposable profile for every launch, `BREADBOARD_QA_GUEST_LAYOUT=control` and `BREADBOARD_QA_SHARE_TAB_EVENTS=1`. Leave allocator and activity flags unset. The two switches below select the four configurations in launch order.

| Configuration | `BREADBOARD_QA_CHROMIUM_PRESSURE` | `BREADBOARD_QA_BROADCASTS` |
| --- | --- | --- |
| Control | limit-control | 0 |
| Six, fewer sends | limit-six-small-heap-low-end | 1 |
| Four, fewer sends | limit-four-small-heap-low-end | 1 |
| Six | limit-six-small-heap-low-end | 0 |

For the [six-process comparison](renderer-six-heap-2026-12-15.json) pass the control, ordinary six and six with fewer sends to the summarizer in that order. For the [four-process comparison](renderer-four-heap-2026-12-15.json) pass the control followed by four with fewer sends. The reduced message policy is opt-in. The process and heap switches are confined to QA.
