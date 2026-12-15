# Why switching slowed with fewer renderers

15 December 2026 · [Matched aggregate measurements](switch-timing-2026-12-15.json)

**Keep the process and memory settings off.** The configuration saved 33.0% of renderer and graphics commit one minute after switching. The 40% goal remained 248 MiB away at that checkpoint. First-click p95 rose from 46.8 to 77.1 ms. The allowance for slower clicks requires at least 40% savings at 15 minutes, 30 minutes and after revisits.

In the control, the two selected Gardens and the background Garden driving the test ran in three separate processes. In the trial, all three shared a process. Main-process activation took about 2 ms at p95 in both. The time to observe the new tab state grew substantially. The first matching captured pixel also took longer, so delayed state delivery alone cannot explain the result. Process placement, the smaller heap and the low-memory device policy changed together. This pair does not isolate a single cause.

| Time in ms, median / p95 | Control | Soft limit of six with smaller heaps |
| --- | ---: | ---: |
| Main process synchronous activation | 1.4 / 1.7 | 1.3 / 2.0 |
| Driver observes presentation | 2.8 / 4.0 | 32.4 / 37.4 |
| Full selection call | 5.6 / 10.1 | 35.4 / 42.2 |
| Locate the composer | 8.2 / 10.9 | 1.6 / 20.6 |
| Dispatch through click confirmation | 6.7 / 8.7 | 9.6 / 23.2 |
| Full first click | 23.6 / 46.8 | 54.3 / 77.1 |
| First matching pixel in separate marker test | 29.9 / 38.8 | 70.0 / 76.4 |

In the trial, switch 22 set the first-click p95. Selection took 37.1 ms, locating the input took 23.6 ms and dispatch through confirmation took 13.5 ms. The remaining 2.9 ms was outside those intervals. Main-process activation took 2.3 ms during that switch. In the control, switch 6 set the p95 with 6.8 ms for selection, 7.7 ms to locate the input and 29.2 ms for input confirmation.

| 26 live tabs with nine protected | Control | Trial |
| --- | ---: | ---: |
| Renderers after settling | 36 | 14 |
| Renderer and graphics commit while reading, MiB | 3,262 | 2,347 |
| After revisiting all tabs, MiB | 4,213 | 2,867 |
| A minute after switching, MiB | 3,535 | 2,369 |
| Reading CPU seconds per minute | 23.21 | 25.55 |
| Tree CPU seconds over 50 switches | 17.72 | 27.08 |
| Replaced documents / unexpected marker samples | 0 / 0 | 0 / 0 |

All 25 guests retained their dimensions and all nine sites kept their scroll position. Both configurations sent 358 direct and 752 background tab messages over the 50 switches. The control recorded two outgoing marker samples and the trial recorded zero.

## What each timer measures

The [runner](../../qa/electron/specs/investigation/tab-residency.spec.ts) switches between two pinned Gardens 50 times. The first Garden in the workload is a third page. It drives these switches from the background. The process assignment checks verify that the two targets and the driver keep their original renderers through the timed sequence.

- The [main process probe](../../qa/electron/residency-broadcasts.ts) times the synchronous call to [activate](../../desktop/src/main/tab-manager.ts#L7806), including its synchronous presentation and messaging work. Asynchronous draws and delivery continue after this call returns.
- The [driver](../../qa/electron/residency.ts#L98) measures the time from the command to the first indication that the selected tab is presented and no longer pending. The runner's selection interval also includes calling the driver and receiving the result.
- [Locating the composer](../../qa/electron/residency.ts#L361) includes verifying the document, querying its input and checking that it receives the hit. The input timer covers mouse event dispatch through confirmation that a trusted click focused the intended composer. It includes a polling interval of up to 4 ms between checks plus scheduling delays.
- The full first-click time includes all calls from the runner. The [summarizer](../../qa/electron/summarize-residency.mjs) retains every observation, including the first two. It ranks the stages separately and also reports the individual switch at the 95th percentile of the full time, the third slowest of 50. The stages overlap and their p95s can occur on different switches.

## Reproduction and limits

Use the [same 26-tab fixture](renderer-combinations-2026-12-15.md#reproduce) with ordinary message delivery in both launches. Set `BREADBOARD_QA_SWITCH_TIMING=1` for both. Use `BREADBOARD_QA_CHROMIUM_PRESSURE=limit-control` for the control and `limit-six-small-heap-low-end` for the trial. Give the summarizer a new output path followed by the control and trial reports. It rejects mixed instrumentation, missing observations and different document or helper populations.

The first control identified one helper as a spare at load and as browser chrome during reading. It failed the population check and was excluded. The trial ran next, followed by a repeat control. The runs used the same staged shell and [repaired standalone dashboard](tab-events-2026-12-15.md#a-missing-server-module) as the earlier comparison. They predate the latest source changes to notification reads, Garden refresh and upload recovery.

These timings use synthetic input in a disposable profile. A physical click in the visible tab strip takes a different path. The workload covers one minute of reading, all 26 revisits, 50 switches, one minute of settling and 20 separate pixel checks. The 15- and 30-minute checkpoints, physical input and Liquid Glass comparison remain necessary for any candidate that passes this initial test.
