# Idle work in 26 open tabs

15 December 2026 · Windows · Electron 43.8.10 · hardware graphics · 60 Hz at 125%

**Skip the CAD timer on parked blank pages. Keep the global change off.** An [isolated 26-tab pair](idle-renderers-2026-12-15.json) found 11,363 timer callbacks with fixed checks and 1,893 with on-demand checks, a drop of 83.3%. Most of the saved callbacks did very little work. Overall renderer and GPU CPU fell only with Terminal selected before minimization. Combined private commit was nearly identical during ordinary reading. This result leaves the 40% memory target open.

## What the timer does

The [preload](../../desktop/src/preload/preload.ts) checks whether the mouse or pen is over a CAD canvas every 100 ms so that moving or editing the viewer under a stationary pointer updates the native title hint. Before any input there is no position to check. The global trial started the interval on pointer movement or press and cleared it when the pointer left, the document became hidden or the window lost focus. It checked the current point immediately.

Each cell shows fixed / on-demand results. The CPU columns are CPU seconds per minute from the untraced intervals. Commit covers all 36 renderers and the GPU process. Timer counts come from separate recordings lasting about 13 seconds each.

| Window | Timer callbacks | In fully hidden groups | Renderer CPU | GPU CPU | Combined commit, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Garden selected | 3,224 / 549 | 1,897 / 239 | 11.59 / 10.16 | 8.34 / 11.61 | 3,499 / 3,499 |
| Terminal selected | 3,369 / 552 | 2,004 / 212 | 18.98 / 15.55 | 45.60 / 42.41 | 3,596 / 3,593 |
| Minimized | 1,512 / 345 | 617 / 241 | 1.63 / 2.97 | 0.00 / 0.38 | 3,577 / 3,536 |
| Restored | 3,258 / 447 | 1,901 / 233 | 12.32 / 13.46 | 46.57 / 46.19 | 3,572 / 3,581 |

Groups containing 23 fully hidden tabs in each visible condition and all 26 when minimized recorded zero animation frame callbacks. They issued 6 / 12 resource requests with the Garden selected, 0 / 1 with Terminal selected and none during minimization or restoration. The selected pages received 764 / 763, 767 / 766 and 760 / 765 animation callbacks respectively. No animation callbacks appeared while minimized. The total CPU rate with tracing on differed from the clean samples by up to 10.3 CPU seconds per minute, including normal variation between intervals.

The two blank application guests accounted for 1,028 / 0 timer firings across the four traces. Their combined CPU during the four separate clean windows totaled 0.141 / 0 measured seconds. The browser partition's blank guest had zero timers in both arms. The new source default waits for mouse or pen input on `about:blank` only. Navigation starts a new preload. To roll back, set `BREADBOARD_CAD_HINT_ON_DEMAND=0`. The broader trial remains available with `1`.

The [blank-page integration check](../../desktop/tests/fixtures/cad-navigation-hint.cjs) used a fresh Electron profile and an isolated preload. With rollback, the empty page fired 12 timers over 1.2 seconds. With the new default, it fired zero. After inserting a canvas into the same document, the test recorded 13 / 12 timer callbacks during a second 1.2-second recording, with immediate hints for both mouse and pen. Editing, refocusing a stationary canvas, pointer exit and blur passed. The narrower change followed the full desktop pair and has no separate whole-app savings estimate.

### Return checks

All 50 synthetic first clicks passed in each run, with p50 of 21.7 / 21.8 ms and p95 of 31.1 / 26.5 ms. Whole-tree CPU for these switches was 14.08 / 16.06 seconds. The slowest of nine Garden returns took 169 / 181 ms. In 20 later marker probes per arm, correct-pixel p95 was 36.7 / 39.4 ms and correct pixel through click was 47.6 / 48.6 ms. The probe saw four / three samples of the outgoing page and no other unexpected colors. The first clicks occurred before instrumentation and the pixel checks followed it. This single diagnostic pair and the [earlier five pairs](desktop-tab-resources-2026-12-13.md#cad-pointer-checks) show no consistent whole-app win for changing every loaded page.

Both runs had nine unavailable video transcription responses, two unauthorized voice or narration requests, one failed clap controls request and two or three missing favicons. The monitored recommendations and agency endpoints succeeded. All original documents were still present at the end.

## What minimization releases

The fixed-timer run kept all 26 documents. With Terminal selected, 36 renderers and the GPU process committed 3,596 MiB. Minimizing the window left 3,577 MiB. The GPU process used 9.42 CPU seconds in a 12.40-second untraced interval while Terminal was selected and 0 measured CPU seconds in 12.63 seconds minimized. Windows still reported 1,090 MiB of private bytes in the GPU process. Preventing hidden animation has little effect on that retained allocation in this short sample.

| Processes | Private MiB with Terminal selected | Private MiB minimized | Shared images with Terminal selected, MiB | Occupied main V8 heap with Terminal selected, MiB |
| --- | ---: | ---: | ---: | ---: |
| Nine Gardens | 875 | 851 | 91 | 146 |
| Four PDF viewers | 456 | 457 | 70 | 53 |
| Two Terminals | 231 | 222 | 85 | 31 |
| Nine local sites | 271 | 272 | 62 | 16 |
| Plan and Settings | 134 | 136 | 21 | 13 |
| Prepared home | 122 | 126 | 31 | 19 |
| Three blank guests | 73 | 73 | 0 | 4 |
| Shell, browser panel and remaining helpers | 341 | 350 | 8 | 36 |
| GPU | 1,094 | 1,090 | — | — |

The first two columns are Windows private bytes, rounded independently. The [Chromium allocator dump](../../qa/electron/graphics-allocations.cjs) follows the CPU samples. It reports page resources that can overlap other accounting. The full shared image counter was 388 MiB with Terminal selected and 357 MiB when minimized. The role columns exclude images with no known owner. Never add those counters to Windows commit. Occupied JavaScript heap includes objects that might be collectible.

The two largest groups of user documents together accounted for 1,331 MiB. The 40% cut at this particular checkpoint would need about 1,438 MiB. Even closing all thirteen of those documents would leave a gap if the other processes stayed unchanged. This is a scale estimate only. A successful policy must preserve protected work, usable tabs and return speed and pass all three long-run checkpoints.

## Garden document refresh

The [Garden listing hook](../../dashboard/src/app/components/use-garden-document-listing.ts) retains an already empty document list and unchanged, ordered folder names. Each focus still performs a no-store read. Any nonempty document list replaces the old one, so a change to reading progress can be applied even when every file name stays the same. The change introduces no cached copy of the listing.

The [headless Edge test](../../dashboard/tests/garden-document-listing-browser.test.mjs) sent 50 separate focus events to the extracted hook. The original setter logic raised the component's React commit count from 2 to 52. With the new checks it stayed at 2. Both versions performed all 50 reads against a simulated endpoint. The revised test also verified folder addition and reordering, a newly visible note, changed understanding of that note, an unavailable endpoint, manual refresh and removal. This is enabled in dashboard source. The standalone app used in the timer comparison predates this change and the [empty upload recovery optimization](tab-events-2026-12-15.md#returning-to-a-garden-with-no-pending-uploads).

## Method and limits

Both trials use the same staged standalone dashboard and Electron shell as the [shared subscription runs](tab-events-2026-12-15.md), with the five missing chunks restored from the same compiler output. The original build manifest predates those repairs. The run is isolated from the installed app and its account. The fixed timer runs first. The comparison changes only the requested CAD timer policy. Both use the shared tab listener, normal process placement, an isolated browser partition and hardware graphics.

The [driver](../../qa/electron/specs/investigation/tab-residency.spec.ts) opens 26 local destinations, keeps nine explicitly loaded, revisits all 26 and verifies 50 alternating synthetic first clicks. After the ordinary graphics workload it releases automated focus on the inactive native controller and checks the four idle conditions. Pixel probes run afterward. There is no physical input or actual CAD model in this test.

Each [measurement](../../qa/electron/residency-activity.ts) waits six seconds after selection. It measures Windows process CPU and commit over a 12-second wait with tracing off. A separate trace spans a second 12-second wait and two sampler calls. The counts cover that full recording. The traced and clean CPU intervals can differ, so use the clean intervals for CPU comparisons. Both cover only renderers and GPU. Whole-tree CPU and long sessions still need independent checks. A detailed memory trace follows, with a 1.2-second trigger. An earlier pilot with a 3.3-second recording produced no detailed GPU dump. Both completed runs used six seconds per recording.

The [analysis](../../qa/electron/idle-renderers.cjs) requires unchanged document identities, unique renderer ownership, stable process creation times, the same sampled visibility by group in each arm and a reconciled sum of private bytes. Only groups whose tabs were all hidden at both observations count toward the hidden totals. Chromium reported the native controller Garden as visible alongside the selected page, so both pages in its mixed group are excluded from hidden-only counts. The window state is verified separately. A focused document can still be hidden in this setup.

The Terminal draw counter intercepted zero WebGL2 `drawArrays` calls even on the selected page. It provides no positive control for the wallpaper. JavaScript animation callbacks describe scheduling only. This experiment cannot assess Liquid Glass FPS, visual fidelity or input timing for promotion.

To reproduce, use the [staged setup](tab-events-2026-12-15.md) with `BREADBOARD_QA_SHARE_TAB_EVENTS=1`, `BREADBOARD_QA_BROADCASTS=0`, `BREADBOARD_QA_CHROMIUM_PRESSURE=limit-control` and `BREADBOARD_QA_IDLE_WORK=1`, then repeat with `BREADBOARD_QA_IDLE_WORK=pointer`. Run the [summary script](../../qa/electron/summarize-residency.mjs) with a new JSON path followed by the two raw reports in that order. The script keeps diagnostics separate from timing comparisons. Raw traces stay inside the disposable profiles.

## Verification

The Electron QA and desktop test TypeScript projects passed. The new Garden hook passed strict TypeScript and ESLint checks. The workspace TSX parsed successfully. A fresh standalone or packaged build with these source changes is still needed.

- 27 tests passed for the activity parser, residency checks and graphics accounting.
- Four CAD checks passed for the isolated preload, stationary pointer handling, cleanup and rollback.
- 14 Garden tests passed for document lists, upload recovery, folder changes and Markdown creation. Two stale test fixtures needed updated imports, isolated file sync and an explicit dashboard directory for the Quartz worker. The two folder checks also passed when launched from the repository root after that fix.
