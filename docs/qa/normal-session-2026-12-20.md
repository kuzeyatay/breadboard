# Breadboard session profiling after the December 20 restart

## What counts as a pass

The [December 19 session plan](normal-session-2026-12-19.md) calls for 30% less process-tree CPU time and 25% less time-weighted private working set across a normal session. The return from a long-idle tab must show no measurable slowdown, no extra reloads, no lost input and the same visual result. A microbenchmark or a single desktop capture cannot certify that outcome.

## What was running

The local development executable started at 14:27:49 UTC on December 20. The Dashboard manifest was built at 14:27:05. Its production bundles contain the assistant-message index and shared Garden cache from December 19. The shell on disk changed again after startup. Reopening the window cannot establish which later changes a running process loaded.

A passive Windows observer recorded cumulative user plus kernel CPU and private working set for descendants of the live root, with process creation time to distinguish reused IDs. It did not attach a debugger, open a guest, or read chat or Garden contents. An observer that joins after launch misses work by processes that exit between samples and some CPU at exit. Observed CPU is a lower bound. RAM is trapezoidally weighted by elapsed time. The observation windows overlap and have different work in flight. They are **not a before-and-after test**.

| Window in UTC | Samples | Observed CPU seconds | Private working set, MiB |
| --- | ---: | ---: | ---: |
| 16:05:30 to 16:16:10 | 61 | 1,690 | 6,631 |
| 16:14:26 to 16:57:26 | 185 | 9,731 | 8,522 |

| Component in the second window | CPU seconds | Mean private MiB |
| --- | ---: | ---: |
| Renderers | 2,619 | 4,141 |
| Electron main process | 2,165 | 398 |
| Graphics | 1,018 | 969 |
| Transcription Python worker | 701 | 429 |
| Dashboard Node workers | 671 | 885 |
| Quartz Node worker | 665 | 290 |
| Chromium utilities | 469 | 45 |
| Screen capture service | 297 | 283 |
| ChatMock | 252 | 185 |

Other services account for the remainder. The Electron main process varied considerably. During 209 seconds of elevated CPU it used 157 CPU seconds, including 116 on the main Chromium thread and 31 on V8 workers. Later it fell to about 0.05 of one core. This variation makes a single Task Manager screenshot a poor way to choose a rewrite.

The Python spike in the first window included a transient 2.2 GiB transcription process. Later, an external llama-server process was observed under the desktop process alongside transcription. Its executable was outside this checkout and the Breadboard data directory. Its owner and function were not confirmed. No local models, processes or settings were changed for this observation.

## Reproducing the desktop investigation

Use the repository's built desktop and complete standalone Dashboard on Windows with sufficient commit headroom. The repo project uses a disposable, signed-in, local-only QA profile with the critical service configuration. The profile seeds 100 chats with 10,000 linked messages and 20 notes per Garden. It has no personal data or connected accounts. The regular packaged comparison retains its own launch checks. Never pool repository and packaged runs.

```powershell
$env:BREADBOARD_QA_SESSION_TABS='8'
$env:BREADBOARD_QA_SESSION_PROFILE='1'
npm.cmd run qa:electron:repo-session -- --reporter=line
```

Choose one investigation per launch. Set `BREADBOARD_QA_SESSION_VIEWS=1` for the native window captures or `BREADBOARD_QA_SESSION_PILOT=1` for the shortened interaction run. Leave all three selectors unset for the full timed session. Set `BREADBOARD_QA_SESSION_TABS=26` for the larger session. The profiler samples the main process and local Dashboard renderers in an isolated development QA launch. It records counts, first-party frame names and numeric surface diagnostics. Neither profiling nor pixel probes run during timed comparisons.

In the first complete eight-tab profile, ChatMock used 642 of 1,075 CPU seconds over 182 seconds. Local embedding requests were running in a fresh account. The process was using around six cores during the final checks. The graphics process used 108 CPU seconds. These results identify a cold indexing workload. The established live session spent a much smaller fraction on ChatMock.

In the second profile the first Garden window reported itself visible to Chromium even when the desktop reported another tab as the only presented pane. Behind a PDF for about 20 seconds it made eight notification requests for 7,242 KiB and twelve map requests. The same behavior occurred under Terminal, a website, Settings and Plan. The normal window capture check collected six full Electron frames and passed all 20 Garden switches. This verifies the capture path. Comparing two builds is a separate step.

## What a change of desktop host buys

I ran a release build of Tauri 2.11.5 with WebView2 159.0.4402.72 and a minimal Electron 43.8.10 host. Each loaded the same signed-in, standalone Dashboard build under a fresh profile. Both hosts used hidden 1280 × 720 child views, one Terminal or four Terminals plus two Plan and two Settings pages. The [Tauri Windows runtime](https://v2.tauri.app/reference/webview-versions/) uses [WebView2 child processes](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/process-model). A Windows job measured the host and all descendants through exit. The Dashboard server and harness were outside the job.

| Median across five alternating pairs | Electron | Tauri |
| --- | ---: | ---: |
| One page, private working set | 152.5 MiB | 163.1 MiB |
| Eight pages, private working set | 566.6 MiB | 522.2 MiB |
| Eight pages, CPU to readiness plus 3.5 s | 42.6 s | 68.8 s |
| Eight pages, idle CPU per elapsed second | 24.1 ms | 23.2 ms |
| Eight pages, total host CPU through shutdown | 43.4 s | 69.8 s |

Across all five eight-page pairs Tauri used less RAM and more startup CPU. It used less idle CPU in four pairs. Each idle observation ran for roughly 24 seconds. The [per-run observations](host-comparison-2026-12-20.json) include actual sample spans, run order and the median of paired percentage changes. A run that did not drain its child processes before the initial timeout was excluded and the full pair repeated. Time-weighted RAM uses trapezoids over actual sample times. Idle CPU uses meter readings immediately around that interval, so short sampling overhead affects this rate.

These are cold-start and short-idle host comparisons on a working machine. The test excluded the desktop tab shell, agent services, active painting, integration work, long-idle returns and user data. It cannot certify Tauri visual or interaction parity. A 44 MiB host saving in this test gives little evidence for a 25% reduction in a multi-gigabyte whole session. Keep Electron unless a representative integrated prototype changes the result.

## Individual changes

| Isolated workload | Previous | Revised | What was verified |
| --- | ---: | ---: | --- |
| 100-chat map, one updated turn vector, median CPU | 1,227 ms | 15 ms | Same rendered records after each update |
| Same map, median process RSS sampled after updates | 303 MiB | 155 MiB | No input texts or vectors kept in the viewer cache |
| Quartz 12 notes in scope, 200 outside, CPU | 12.14 s | 5.28 s | Same normalized site files |
| Quartz 72 notes in scope, 1,024 outside, CPU | 16.64 s | 6.81 s | Same normalized site files |
| Quartz 137 notes in scope, 1,600 outside, CPU | 30.59 s | 17.91 s | Same normalized site files |
| Quartz 192 notes in scope, 3,200 outside, CPU | 34.42 s | 16.84 s | Same normalized site files |
| Quartz multilingual index, median CPU | 11.84 s | 3.27 s | Same bytes in both JSON files |
| Same index, median peak RSS | 675 MiB | 338 MiB | 104,527,657-byte search index |
| Merge 100 MiB index after scoped publish, median peak RSS | 793 MiB | 503 MiB | Matching complete index |
| 1,000 repeated Swarm status reads, median elapsed time | 114 ms | 13 ms | Separate ownership and schema-change tests |

The map replay used 3,200 generated turns and 64 candidate pages, three runs per version and eight single-vector edits per run. It normalized timestamps from separately created databases. The first map still took about one CPU second. The revised path scores changed chats and reuses only rendered nodes and edges for unchanged chats. The cache respects viewer, Garden, map, title, ordering, message edits, stored vector revisions and temporary-chat visibility. Different server bundles using the same SQLite handle share the same in-flight embedding job.

The Quartz runs used a generated library, the regular CLI, four requested parsers and no custom social images. The CLI's CPU and peak RSS include worker threads and exclude the separate esbuild process. Across the four selected runs, all 577 files matched after normalizing generated explorer IDs and the script cache timestamp. These were individual builds, not a repeated session trial. The index and overlay results use three trials per arm. Full builds still honor the one-parser memory guard. A renderer source change can require one full publication before scoped publishing resumes.

Private working set, process RSS, peak RSS, private commit and JavaScript heap answer different questions. Do not add these savings together or extrapolate them to a percentage for the whole application.

## Standby, notifications and embeddings

* **Voicebox** — In the Windows source launcher with an empty model directory the device probe runs while the server imports its API. The probe process releases its inference libraries on exit. Five alternating offline pairs measured median private working set of 480.0 → 109.6 MiB, private commit of 1,482.8 → 594.5 MiB, startup to health and model status of 5.85 → 4.01 s and lifetime CPU of 6.47 → 5.75 s including the probe. Device information, 18 model states and 63 preset voices matched exactly. An empty installation pays the remaining import cost on its first backend creation, about 4–5 s in the initial checks and 12 s under contention. No weights were downloaded. Existing caches retain the warm path. Frozen packaged speech executables use their separate reviewed binary and do not receive this source-launcher optimization.
* **Notifications** — The worker checks for an indexed dismissal before parsing the corresponding message metadata. In a 401-message inline-answer fixture the median pending query fell from 11.6 to 1.6 ms and the unread query from 11.0 to 0.5 ms. An unchanged 5,000-record synthetic inbox yielded a 93-byte internal reply instead of 601,289 bytes and an empty HTTP 304 body. Hashing a fresh result added worker work in that case. The client must still check visibility and retry failed receipts. Covered Garden rail, map and unread timers coalesce missed ticks on reveal and keep presented split panes live.
* **ChatMock** — Setting the [ONNX Runtime session option](https://github.com/microsoft/onnxruntime/blob/main/include/onnxruntime/core/session/onnxruntime_session_options_config_keys.h) to stop spinning after a run retained all inference threads and the same vectors. In an interleaved check of 96 queries and 24 batches per setting, the bundled model averaged 421 → 56 CPU ms per short query and 6,318 → 5,525 CPU ms per batch. Development Python averaged 467 → 90 and 6,518 → 6,024 CPU ms respectively. Wall times were mixed. Median concurrent query latency rose from 13.48 to 15.38 ms in the bundled check. A long-idle desktop comparison is still required.

To repeat the standby check in a temporary local profile, run the following from the repository root with the managed Python environment installed.

```powershell
.runtime/voicebox-venv/Scripts/python.exe -I -B qa/memory/bench-voice-standby.py vendor/voicebox
.runtime/voicebox-venv/Scripts/python.exe -I -B qa/memory/bench-voice-standby.py vendor/voicebox --first-use
.runtime/voicebox-venv/Scripts/python.exe -I -B qa/memory/bench-voice-standby.py vendor/voicebox --nonempty --first-use
```

The script reports the parent process's memory and readiness, then closes the temporary database. Lifetime CPU additionally requires the desktop Windows job sampler around each isolated invocation.
