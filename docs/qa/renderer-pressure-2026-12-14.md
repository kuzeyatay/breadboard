# Chromium memory and process placement

14 December 2026 · Windows · Electron 43.8.10 · Chromium 150.0.7871.250 · hardware compositing, WebGL and rasterization · 60 Hz at 125%

**Keep these settings out of the default desktop.** With 26 live tabs, the largest settled renderer and GPU reduction against the first process reuse control was 36.91%. First-click p95 went from 26.1 to 160.8 ms. A milder limit of 12 with the same device policy saved 26.65% and recorded 28.9 ms. The device policy on its own passed the 60 Hz Liquid Glass comparison. Other performance, state and isolation checks still apply.

## Windows private commitment

The application kept **all 26 shell tabs**. All rows in this table use one control and the same workload. Combined commit is the sum of renderer and GPU process private bytes in MiB. A negative saving means an increase. The last two columns measure the final checkpoint one minute after 50 switches.

| Configuration | Reading | After 26 revisits | After 50 switches | After 60 s | Saving at 60 s | Renderers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Control | 3,359 | 4,260 | 3,852 | 3,628 | — | 36 |
| [Critical signal](renderer-pressure-critical-2026-12-14.json) | 3,438 | 4,244 | 3,812 | 3,551 | 2.14% | 36 |
| [Low-memory device](renderer-pressure-low-end-2026-12-14.json) | 3,079 | 3,652 | 3,227 | 3,172 | 12.58% | 36 |

The critical signal changed the reading measurement by **+79 MiB** and the settled measurement by **−78 MiB**. The first call took 346 ms including DevTools setup, compared with 5 ms in the control. This occurred before the timed reading interval. The renderer and GPU allocation was already 206 MiB lower at load, before any signal. This pair does not establish a sustained benefit.

The low-memory switch saved **456 MiB** at the settled checkpoint. Renderer commit fell from 2,496 to 2,369 MiB and graphics commit from 1,132 to 804 MiB. Dedicated GPU memory was 115 / 109 MiB and shared GPU memory was 750 / 402 MiB. These GPU counters are separate from commit. Adding them to private bytes could double count allocations. The largest observed difference was at the end of loading, 948 MiB, and had narrowed to 280 MiB after a minute of reading.

## Interaction and CPU

The first-click timer ran from the start of selection until the first trusted click focused the intended live Garden composer. The second probe waited for an actual captured pixel before clicking. CPU is tree CPU seconds during the initial minute after loading. The measurements include process churn and should be repeated before assigning a CPU effect.

| Configuration | Click median / p95, ms | First correct pixel p95, ms | Through pixel and click p95, ms | CPU s/min | Whole tree commit / RAM at 60 s, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 17.7 / 33.8 | 36.6 | 41.1 | 26.51 | 6,484 / 4,501 |
| Critical signal | 17.5 / 37.1 | 37.3 | 42.1 | 19.98 | 6,366 / 4,473 |
| Low-memory device | 18.6 / 26.2 | 42.7 | 51.7 | 23.23 | 6,022 / 3,986 |

The first three configurations each saw one outgoing marker and no unexpected colors before a match. The low-memory trial improved repeated click p95 in this pair but added 6.1 ms to correct-pixel p95 and 10.6 ms to the combined marker and click p95. The order of click results was different in the earlier incomplete instrumentation run. Neither a visible speedup nor parity is established. The critical signal trial raised click p95 to 37.1 ms.

All three recorded nine unavailable video-transcription responses, a failed crumbs request and two missing favicons. The control and critical runs each recorded two additional unauthorized startup responses for voice features. The two monitored recommendation and agency endpoints had no errors. These fixture accounts have optional services disabled.

## Process reuse with 26 live tabs

A [follow-up with the same renderer assignments](renderer-updates-2026-12-15.md) compared ordinary state updates with suppressing redundant sends. CPU during switches fell, but first-click p95 remained above twice the normal control.

The process reuse experiments use a separate control. All include the same partition and blank guest checks. Chromium treats the requested process count as a soft limit. Actual counts depend on which pages can share a process and can exceed the requested number. Combined commit is in MiB.

| Configuration | Reading | After 26 revisits | After 50 switches | After 60 s | Saving at 60 s | Renderers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Control with session checks | 3,338 | 4,234 | 3,640 | 3,573 | — | 36 |
| [Limit 12](renderer-pressure-limit-2026-12-14.json) | 2,995 | 3,799 | 3,312 | 2,909 | 18.59% | 16 |
| [Limit 12 and low-memory device](renderer-pressure-limit-low-end-2026-12-14.json) | 2,558 | 3,206 | 2,659 | 2,621 | 26.65% | 20 |
| [Limit 6 and low-memory device](renderer-pressure-limit-six-low-end-2026-12-14.json) | 2,292 | 2,852 | 2,406 | 2,300 | 35.62% | 13 |
| [Process per site and low-memory device](renderer-pressure-site-low-end-2026-12-14.json) | 2,242 | 2,696 | 2,272 | 2,254 | 36.91% | 7 |

| Configuration | Click median / p95, ms | First correct pixel p95, ms | Through pixel and click p95, ms | CPU s/min | Whole tree commit / RAM at 60 s, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control with session checks | 17.6 / 26.1 | 35.9 | 40.9 | 23.30 | 6,493 / 4,489 |
| Limit 12 | 16.2 / 31.1 | 38.2 | 42.4 | 20.60 | 5,766 / 4,022 |
| Limit 12 and low-memory device | 20.6 / 28.9 | 45.5 | 53.2 | 20.61 | 5,463 / 3,540 |
| Limit 6 and low-memory device | 35.8 / 54.2 | 67.3 | 71.8 | 36.98 | 5,148 / 3,595 |
| Process per site and low-memory device | 47.6 / 160.8 | 82.5 | 88.1 | 25.91 | 5,107 / 3,561 |

The limit alone saved 762 MiB of renderer commitment, offset by 98 MiB more GPU commitment. The largest group contained six WebContents, including two Gardens, a PDF and a Terminal. One group shared the voice helper and prepared Terminal with a Garden. A process failure could therefore affect unrelated work.

With both switches, renderer commit fell by 747 MiB and GPU commit by 205 MiB. The result still exceeded the 40% target by 477 MiB after settling. The reduction was 23.38% while reading and 24.27% after revisits. First-click p95 rose 2.8 ms and the first correct pixel took 9.6 ms longer at p95. The control and process-limit run each saw the outgoing marker once, and the combined run saw it twice. There were no unexpected colors. A PDF shared a process with both dictation and voice. The process assignment differed between launches, so subtracting one trial from the other cannot isolate the effect of just the device switch.

Requesting six processes with the device policy saved 1,131 MiB in renderers and 142 MiB in graphics after a minute of settling. That left a gap of 157 MiB to the 40% target. The saving was 31.34% while reading and 32.64% after revisits. First-click p95 reached 54.2 ms, above even twice this control's 26.1 ms. The two Terminals, a PDF, three Gardens, prepared home page, browser panel, dictation and voice shared one process. The marker probe caught no unexpected or outgoing colors.

With one process per site and the low-memory device policy, 22 app pages and helpers shared one renderer. The nine same-origin websites shared another. Renderer commit fell by 1,351 MiB and GPU commit rose by 32 MiB. The initial 42.77% reduction at load shrank to 32.86% while reading, 36.33% after revisits and 36.91% after settling. The last measurement missed the 40% target by 110 MiB. Tree commit fell 21.3% and private working set fell 20.7%. The probe saw no outgoing or unexpected colors, but took an additional 46.6 ms at p95 to show the intended one. The slowest of the 50 consecutive clicks took 250.5 ms.

The separate first pass through all 26 tabs also regressed. Among the nine Gardens, the slowest selection through document readiness and click took 137 ms for the control, 181 ms at limit 12, 171 ms at limit 12 with the device policy, 197 ms at limit 6 with it and 208 ms using process per site with it.

### Repeat control and uncertainty

The six-process trial initially reported software compositing at the welcome screen. Before the first sample, after loading and at the final check it reported hardware compositing. All measured configurations reported hardware WebGL and rasterization. The driver and analysis now explicitly reject software values for either feature. Dedicated GPU memory at the settled checkpoint was 115 MiB in the first control, 14 MiB at limit 6 and 35 MiB with process per site. This prompted a [second unchanged control](renderer-pressure-repeat-control-2026-12-14.json) immediately after the last trial. That control also used less dedicated GPU memory, 40 MiB, and shared GPU memory rose from 696 to 774 MiB. These counters do not establish which process policy caused a change in allocation.

The second control had all 36 renderers and 26 original documents. Combined commit was 3,470 MiB while reading, 4,340 MiB after revisits and 3,572 MiB after settling. The two controls differed by 3.94%, 2.50% and −0.04% respectively. First-click p95 was 26.3 ms and correct-pixel p95 was 34.3 ms. CPU was 26.21 seconds per minute. CPU and absolute memory measurements vary with the run. Sampling immediately after the final switch took 7.12 seconds in the second control, after click timing had finished. Its other samples took at most 499 ms each.

| Saving against the second control | Reading | After revisits | Settled |
| --- | ---: | ---: | ---: |
| Limit 12 | 13.69% | 12.47% | 18.55% |
| Limit 12 and low-memory device | 26.28% | 26.12% | 26.62% |
| Limit 6 and low-memory device | 33.94% | 34.28% | 35.59% |
| Process per site and low-memory device | 35.40% | 37.88% | 36.88% |

Neither control changes the decision. No candidate reached 40% after revisits, and both of the most aggressive trials exceeded twice either control's first-click p95. The trials used a single run per configuration and did not proceed to 15- and 30-minute testing. All six process reuse runs including the two controls logged nine unavailable transcription responses, one crumbs error and two unauthorized startup responses for voice features each. Two or three favicons were missing per run. None recorded a failure at the monitored recommendation and agency endpoints.

## Process limit with a smaller JavaScript heap

A [fresh matched pair](renderer-pressure-heap-2026-12-14.json) added the [smaller JavaScript heap](renderer-heap-2026-12-14.md) to the device policy and the soft limit of six. The driver verified the JavaScript flags, process settings and partitions in both launches. All 26 original documents survived. Both runs completed the 50 consecutive switches and a separate 20 pixel and click checks. The QA dashboard predates the catalog and PDF experiments.

| Combined renderer and GPU private bytes | Control, MiB | Trial, MiB | Reduction | Above 40% target, MiB |
| --- | ---: | ---: | ---: | ---: |
| One minute of reading | 3,422.93 | 2,363.59 | 30.95% | 310 |
| After 26 revisits | 4,299.29 | 2,893.12 | 32.71% | 314 |
| One minute after 50 switches | 3,592.91 | 2,435.72 | 32.21% | 280 |

At the last checkpoint renderer commit fell by 860.73 MiB and GPU commit by 296.46 MiB. Whole-tree commit fell 18.19% and private RAM fell 18.77%. Reading CPU rose from 23.04 to 23.90 seconds per minute with process churn in the trial. Neither arm recorded failures at the monitored agency and recommendation endpoints.

First-click p95 rose from **27.6 to 36.2 ms**. The first correct pixel took 39.6 / 60.4 ms at p95 and the combined pixel and click test took 48.3 / 68.8 ms. Both arms recorded zero unexpected and outgoing samples. The control had 36 renderers and the trial had 17. The largest group comprised four pages or helpers, compared with ten in the earlier six-process trial. That difference in placement prevents isolating the effect of heap size across the two trials.

**Keep this combination confined to QA.** It missed the memory target at each short checkpoint and slowed input and presentation. No longer soak or Liquid Glass trial was run for this combination. To reproduce it with the setup below, use `limit-control` followed by `limit-six-small-heap-low-end`. The summarizer requires a fresh control that verified the absence of the JavaScript flag.

## Liquid Glass under the low-memory device setting

The [presentation traces](glass-low-end-2026-12-14.json) passed the 5% motion gate at 60 Hz on AC power. The [runner](../../dashboard/scripts/glass/run.mjs) launched a fresh Electron process and profile for each arm of each pair. The starting order alternated, with a warmup in each process, two matching themes and five scene phases. Both arms used the same depth and hidden-work settings, the same WebGL renderer and the same final wallpaper and lens buffer sizes of 1,252 × 953 and 1,024 × 512 pixels.

| Median over five pairs per theme | Dark control | Dark trial | Light control | Light trial |
| --- | ---: | ---: | ---: | ---: |
| Presented FPS | 59.894 | 59.885 | 59.888 | 59.888 |
| Frame p95, ms | 17.118 | 17.120 | 17.127 | 17.110 |
| Frame p99, ms | 17.274 | 17.407 | 17.422 | 17.405 |
| Input proxy p95, ms | 33.074 | 33.037 | 33.089 | 33.119 |
| Missed refreshes, % | 0 | 0 | 0 | 0 |

All 20 measured samples recorded no scans, draws or uploads in the hidden interval and resumed after restore. A separate opaque color ramp on the synthetic page, rendered after the timed motion sweep, preserved all 256 values in each channel. Only channel statistics were saved. This check covers color precision for that canvas. It cannot certify every gradient, transparency effect, display or driver. In the single Terminal fixture the paired median GPU commit fell 79 MiB in dark and 74 MiB in light. These measurements do not measure physical pointer latency, high refresh rates or application-wide input.

```powershell
node dashboard/scripts/glass/run.mjs dashboard/.tmp/low-end-new.json --unified --warmup --low-end-trial --strict
node --test dashboard/tests/glass-trace.test.mjs
```

## What the comparison measures

The separate [five-cycle test](tab-cycles-2026-12-14.md) measured how much the desktop retained after repeated closures. All pressure comparisons here required every document to remain live.

The [driver](../../qa/electron/specs/investigation/tab-residency.spec.ts) opened 26 separate shell tabs in fresh disposable profiles with one fixed standalone dashboard build. The nine empty private Gardens used the same QA wrapper in every run. Direct workspace binding stayed off. Four 64-page PDF viewers, two Terminals, Plan, Settings and nine loopback sites completed the workload. Nine tabs had explicit keep-loaded choices. Neither the live desktop nor its data was used.

Every run visited all 26 destinations, returned to the original controller, read for one minute, revisited all tabs, then switched 50 times between two Gardens. The 15 and 60 second samples start from the end of switching. The window then minimized and restored. A separate two-color check measured the first matching composited marker and the subsequent click 20 times. Every timed click had to focus the correct live composer. These are synthetic inputs. An outgoing sample means the capture saw the old marker before the correct one. The probe cannot rule out a transient between captures. After the pixel checks, all 26 original WebContents and their document time origins had to survive.

All runs opened and detached a temporary DevTools session at the same two checkpoints. Only the pressure trial sent a [critical notification](https://github.com/chromium/chromium/blob/main/content/browser/devtools/protocol/memory_handler.cc#L83-L97), once after loading and once after switching. This measures a Chromium signal with normal Windows headroom. It cannot verify system pressure, safety thresholds or all child listeners. No application pressure policy was invoked deliberately. Chromium's [device classification](https://github.com/chromium/chromium/blob/main/base/system/sys_info.cc#L182-L201) is a separate startup choice that can change [compositor memory policy](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/widget/compositing/layer_tree_settings.cc#L467-L498).

The optional [renderer process limit](https://github.com/chromium/chromium/blob/main/content/browser/renderer_host/render_process_host_impl.cc#L5262-L5273) asks Chromium to reuse compatible processes. An initial process-limit trial stopped while opening tab 25 because a site grouped with an unknown shell or spare. The partition-aware comparison now identifies the single unclaimed browser webview using its exact about:blank URL, session, webview type and local desktop shell host. It checks both before and after each process sample. The test stops if a site or that browser guest shares a renderer with an app or unknown page. Several same-origin loopback sites can share more than ordinary websites on distinct domains. These experiments do not establish crash isolation or protection across accounts. Neither sandboxing nor site isolation was disabled.

The first exploratory set had an instrumentation error. It tracked total requests but missed category counters. The [summarizer](../../qa/electron/summarize-residency.mjs) rejected those reports. The driver now uses the same condition to record and publish categories. A fresh comparison verifies every count, build, renderer and GPU sample, tab population, live documents, and the rendering configuration. A minute of reading cannot establish the 15- and 30-minute targets. Process churn can affect CPU and private working set. The staged build predates the latest inbox and navigation lookup changes.

## Reproducing the trials

Use the [isolated standalone setup](garden-binding-2026-12-14.md#method-and-reproduction) and one fixed shell. Run one case at a time with the same staged dashboard, report hashes, display and GPU driver. Leave the other workspace, heap, process-per-site and graphics-release experiments unset.

```powershell
$env:BREADBOARD_QA_RESIDENCY='defaults'
$env:BREADBOARD_QA_RESIDENCY_SCENARIO='graphics-return'
$env:BREADBOARD_QA_RESIDENCY_TABS='26'
$env:BREADBOARD_QA_DEFAULT_KEEP='0'
foreach ($mode in @('critical','control','low-end','limit-control','limit','limit-low-end','limit-six-low-end','site-low-end','limit-control')) {
  $env:BREADBOARD_QA_CHROMIUM_PRESSURE=$mode
  node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
  if ($LASTEXITCODE -ne 0) { throw 'Incomplete Chromium comparison' }
}
Remove-Item Env:BREADBOARD_QA_CHROMIUM_PRESSURE
```

Compare the critical and low-memory trials with `control`. Compare the four [process reuse options](../../qa/electron/renderer-policy.cjs) with each `limit-control` run, which uses the same additional partition checks. Use `node qa/electron/summarize-residency.mjs new-output.json control/tab-residency.json trial/tab-residency.json`. Use a new output file for every comparison. The memory checks use the sum of unique renderer and GPU process private bytes, with working set and GPU counters separate. Renderer role totals refer to exclusive processes only.
