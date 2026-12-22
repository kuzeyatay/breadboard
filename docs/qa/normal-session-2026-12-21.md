# Breadboard session profiling on December 21

The [December 19 plan](normal-session-2026-12-19.md) defines the targets and the [December 20 report](normal-session-2026-12-20.md) includes the Tauri experiment. The acceptance criteria are a 30% reduction in total CPU seconds and a 25% reduction in time-weighted private working set under the same workload. Returning to a long-idle tab must preserve content, draft state, scroll position, appearance and responsiveness. The individual measurements below cannot establish a full-session pass.

## What the restart picked up

The local development executable started at 04:41:14 UTC. The attempted build before it rolled back. The restored Dashboard manifest still identified the December 20 14:27:05 build with fingerprint `0cecfe7634e30c4b629e248251e09e6d6865b0d537685db781d022bda60d4c19`. Changes to Dashboard source since then need a successful rebuild and a new process to reach the running UI. Independently launched services can load source or their own builds on different schedules. I left the live process, user profile and active jobs alone.

A passive Windows observer took 180 samples from 04:41:15 through 05:29:14 UTC. It followed the main process and descendants, identifying each PID by creation time. CPU sums include observed user and kernel time and miss some work at process exits. RAM averages use elapsed-time trapezoids of private working set. Missing processes count as absent. The largest interval was 24.61 seconds. This was an active development session with publishing, transcription and ingestion work.

| Process group | Observed CPU seconds | CPU share | Mean private MiB | Largest sample, MiB |
| --- | ---: | ---: | ---: | ---: |
| Renderer processes | 2,256 | 25.4% | 3,183 | 4,012 |
| Quartz | 1,131 | 12.7% | 371 | 2,885 |
| Electron main process | 1,130 | 12.7% | 336 | 471 |
| GPU process | 864 | 9.7% | 648 | 1,096 |
| Transcription | 683 | 7.7% | 311 | 2,234 |
| Screen capture | 636 | 7.2% | 374 | 652 |
| Dashboard | 596 | 6.7% | 628 | 1,648 |
| Audio transcoding | 348 | 3.9% | 8 | 38 |
| ChatMock | 306 | 3.4% | 151 | 215 |
| Entire observed tree, including other services | **8,869** | **100%** | **7,127** | **10,895** |

The per-group peaks occur at different times. This sample spans a different mixture of tasks from December 20, so their totals cannot be compared to estimate savings.

The OCR service started a local model inside this tree. I separately confirmed that a second model, Qwen, ran under Breadboard's development launcher, outside the Electron tree. At 05:42:15 UTC OCR used 371 MiB private working set and 3,336 MiB private commit. Qwen used 3,379 MiB private working set and 5,954 MiB private commit. The difference matters when looking at Windows' build admission limit. A Windows committed allocation need not be resident in physical RAM. Adding the entire Qwen snapshot to the table's time-weighted average would be incorrect.

## Rendering and notifications

The desktop profiler used a fresh synthetic account in the real development Electron executable, the December 20 standalone Dashboard, eight seeded tabs and native GPU acceleration. It measured each surface for 20 seconds. The initial Garden remained visible according to Chromium while entirely behind other pages. It accounted for 4.21 seconds of renderer main-thread work behind a PDF, 3.58 seconds behind Settings and 3.98 seconds behind Plan.

- Broski now advances the simulation and theme transition while a pane is covered, then renders on the first presented frame. A deterministic test covered 180 frames without issuing WebGL commands, copying a canvas or measuring layout. The first visible frame matched a continuously drawn control after the same reaction and theme change. The test also covers split panes. All 32 focused tests passed.
- A desktop page used to mount every notice in a CSS-hidden host in addition to the native overlay. Pages now keep inbox and read-receipt state and omit that hidden subtree. The visible desktop overlay and browser host keep their original code. A headless component test using 24 generated notices, the production React build and the desktop hiding rule alternated five pairs. The hidden host had no layout boxes in either arm. It previously mounted 24 editors, 72 canvases and 643 event listeners per page. The new path added none. Median main-thread work during the first three seconds dropped from 571.45 ms to 6.22 ms. Additional JavaScript heap after collection fell from 4.17 MiB to 0.04 MiB. This isolates hidden component work. Only a separate full-window capture can check desktop appearance.
- The desktop notification poll orders covered index entries before opening message bodies. It keeps all eligibility and receipt checks ahead of the actual limit, including when many newer replies are hidden. The phone queue remains oldest first. With unrelated writes between pairs, median wall time over 80 pairs on a file-backed SQLite database fell from 70.55 to 15.29 ms for 5,000 replies. For 2,000 replies with 16 KiB metadata it fell from 199.19 to 8.98 ms. A quiet inbox took 2.60 and 2.62 ms. All response digests matched. A more complex two-query fallback was discarded.
- 71 inbox, messaging and browser tests passed. Seven focused layout, delivery, sound and presence tests passed after adding the missing toolbar target to the layout test double. The groups overlap.

## Embedding worker

The production embedding session now also turns off busy waiting within a request via ONNX Runtime's [intra-op spinning control](https://onnxruntime.ai/docs/performance/tune-performance/threading.html). Parallelism, weights and dimensions are unchanged. The earlier force-stop option still applies at the end of inference. Eight service tests passed.

The paired mode in [bench-model-idle.py](../../qa/memory/bench-model-idle.py) ran both settings interleaved after warming the same model. Each arm ran 40 single queries, 10 batches of 16 texts and 10 concurrent query and batch pairs. All output bytes agreed within each runtime. CPU is the mean process time per operation, including the threads. Wall times are medians. A change in model call latency is separate from tab restoration.

| Runtime and case | CPU ms before | CPU ms after | Wall ms before | Wall ms after |
| --- | ---: | ---: | ---: | ---: |
| Development, one query | 391.40 | 28.51 | 6.06 | 7.34 |
| Development, batch | 4,871.88 | 2,768.75 | 517.17 | 504.39 |
| Bundled, one query | 405.08 | 17.58 | 6.00 | 7.42 |
| Bundled, batch | 5,218.75 | 2,992.19 | 650.54 | 694.20 |

The bundled batch median increased by 43.66 ms. Its p95 went from 1,348.95 to 822.69 ms in this small sample. With a concurrent query the bundled batch used 3,056.25 CPU ms for both operations, down from 4,671.87. The concurrent query's median response rose from 11.19 to 12.34 ms. A stricter three-thread cap lengthened batch latency substantially in preliminary runs and was rejected.

## Desktop transfers

A chat or voice upload previously went from the collected chunks through `Buffer.concat`, a second contiguous copy and then the copy made by the Fetch implementation. [The bounded reader](../../desktop/src/main/bounded-body.ts) now checks the entire size before looking up credentials or contacting the destination. It replays a private, ordered stream with the measured length for large or multi-part bodies. Empty and single small uploads keep the simple Fetch path. Overflow still cancels the source and returns HTTP 413. The limits remain 32 MiB for chat and 26 MiB for the multipart voice envelope.

A local Node 24 test exercised the real chat forwarding functions and constructed and drained an outgoing Request without a network connection. It reused a synthetic 64 KiB block 384 times to isolate additional allocations. In 36 alternating pairs with a 24 MiB body, the SHA-256 digests agreed. Median wall time including a checksum was 53.00 ms before and 28.66 ms after. Total process CPU measured 3,030 and 1,468 ms respectively. Additional ArrayBuffer bytes visible after constructing the outgoing request went from 72 MiB to zero. This excludes the input, network stack, and non-ArrayBuffer allocations.

Immutable public assets use a Blob so each renderer can consume or cancel its own response. The existing per-asset and LRU byte limits and retry policy remain. For 12 readers of a 1 MiB asset, 12 paired Node runs measured median response creation and drain time of 7.82 ms with an ArrayBuffer and 4.07 ms with a Blob. Additional ArrayBuffer memory before the readers began was 24 MiB and zero respectively. That comparison excludes initial cache population. Using a Blob for uploads increased latency and was discarded.

19 transport tests passed after compiling an isolated desktop copy. They include a real Electron check of ordered bytes and declared length for a 2 MiB plus 17 byte transfer, multipart and JSON uploads, six occupied sockets, a 1,757-page PDF, stream cancellation, renderers sharing public assets and rejection of requests above both limits.

## Publishing, transcription and idle OCR

From 05:34:26 to 06:20:11 UTC, 90 passive samples of the same live desktop tree counted at least 6,648 CPU seconds. Quartz publishing accounted for 23.4%, speech recognition for 16.3%, renderers for 10.8%, the Dashboard for 8.5%, the main process for 6.9%, audio conversion for 5.8% and GPU work for 4.9%. The time-weighted private working set was 7,871 MiB and the recorded peak was 10,921 MiB. This busy interval included a separate QA compilation on the same machine near the end. Its processes are outside the measured tree and can still affect scheduling and paging. The separate Qwen server launched by the development script is also outside the tree. Its 600-second idle policy worked, dropping private commit from 6,007 to 724 MiB.

In the desktop tree, an OCR server held roughly 3.2 GiB of commit for over 13 minutes of near-idle time while a publishing lease remained valid. A separate local experiment used the two installed llama.cpp builds, the repository’s verified HunyuanOCR weights, a generated page and an eight-second test timeout. Checks of `/v1/models` kept working during sleep. All 14 OCR responses had the same text digest. [llama.cpp documents which endpoints keep the model asleep](https://github.com/ggml-org/llama.cpp/tree/master/tools/server#sleeping-on-idle).

| Isolated server | Warm | Asleep | Wake request | Next warm request |
| --- | ---: | ---: | ---: | ---: |
| Bundled CPU, private working set | 1,845–1,846 MiB | 17–18 MiB | 15.8–18.0 s | 11.8–12.7 s |
| Development GPU, dedicated video memory | 2,421 MiB | 18 MiB | 2.71–3.00 s | 0.30–0.31 s |

GPU private working set moved from about 298 to 221 MiB and private commit from 3,020 to 254 MiB. Video memory and Windows commit are separate from physical RAM and must not be added to the RAM savings. The candidate uses a five-minute timeout only for explicitly provided local weights. This affects the next background OCR inference after an idle period. The tab’s status request reads the models endpoint. The experiment does not measure tab return latency.

I applied the 300-second timeout to the Dashboard and Runtime V2 launch paths for local weights. An older child process that explicitly rejects this flag can restart without it within the existing restart budget. A model fetched by repository ID does not receive the option. The isolated suite passed all 98 checks, including old and new argument handling, crash recovery, graceful stop, uploads, strict parsing and status probes. The initial incomplete test copy lacked the tracked `.env.example` fixture. It was added from Git before the full rerun.

## Desktop tab updates

The delayed tab broadcast now measures native notification geometry once in each synchronous pass. A tab moved to another host uses that host’s own geometry. The next broadcast reads the window again. The change leaves the number of messages, selection policy, retention and incoming-surface rules alone.

A replay used the production TypeScript methods and notification rectangle code with simulated Electron views and IPC. Four overlay positions produced the same receipts. In five alternating pairs of 1,000 updates with 26 tabs, each arm sent 25,000 messages. Window walks went from 25,000 to 1,000, bounds reads from 75,000 to 3,000, and median CPU from 594 to 47 ms. That saves about 0.55 ms per background broadcast in this fixture. It does not estimate first-click latency. Both desktop TypeScript builds passed. All 58 selected tests passed, including the native notification input check at different zoom levels, surface retention and heap pressure. The initial isolated test directory omitted its tracked C# bounds helper, which I added before rerunning the complete group.

The visible overlay used to enqueue a sound check on every tab state and keep a cancellation function for every check until the next card or visibility change. It now compares the visible rectangles and shares one abort signal while shown. Completed checks leave no listener. Hiding or removing the host cancels an outstanding request without cutting short a note already playing. In the browser test 500 equal rectangle reports requested zero extra sound locks and the next change requested one. The unit test covers a pending lock, a slow audio device and an already playing sound.

## Reading the site index during a scoped publish

A publish of one Garden updates the search index for the entire library. The previous streaming writer avoided a large copy at output, but the worker still held a library-sized Buffer, a decoded copy and all parsed notes together. [The worker](../../dashboard/scripts/runtime-v2-quartz-publish-executor.mjs) now parses complete groups of entries with a reusable 2 MiB buffer. It tries a compact JSON member boundary, validates the candidate using the JSON parser and expands the buffer if a single entry or the formatting requires it. This is a starting buffer size. Very large individual notes and differently formatted indexes can still require a larger buffer. File, type and 512 MiB checks are preserved.

A generated 104,527,657-byte index supplied the same input for seven alternating pairs. Each arm emitted the same 511 keys, 104,324,995-byte search index and matching smaller metadata file, verified by digest. Median maximum RSS was 449 MiB before and 269 MiB after. The JavaScript heap sample increased from 133 to 147 MiB. Median wall time changed from 374 to 367 ms. Process CPU increased slightly from 375 to 390 ms. An earlier implementation retaining separately re-encoded entries used 202 MiB but cost 875 versus 594 ms CPU in its three-pair comparison, so I dropped it.

The isolated publishing suite passed 17 checks. The new test includes a four-byte character crossing a 2 MiB boundary, a multi-megabyte value, nested objects, numeric keys, `__proto__`, removal of old scoped pages and a malformed tail that must not replace the live index. A separate differential test forced short reads and small buffer sizes. Both implementations agreed on 283 valid inputs and rejected the same 304 invalid inputs.

## Publishing rendered pages

A scoped publish of generated class notes spent time building an ancestor list for every HTML node on each pass. The HTML transforms only use the current element, its parent and its index. They now walk those directly. They continue to visit children added during transclusion and to revisit an index after replacing an invalid tag. Page rendering skips the extra deep copy when the parser returns a private tree decoded from the spill directory. Watch mode and callers that share the tree still clone it.

For the traversal check I loaded the first generated article from each test site, then alternated the two walkers in one process. The visitor counted elements and used their indexes, parent sizes, tag names and links. Eight passes per variant processed at least 125,000 elements apiece. Mean elapsed time below is divided by the number of copies of the article per pass.

| Generated article | Elements | Previous ms | Revised ms |
| --- | ---: | ---: | ---: |
| Transcript | 618 | 1.084 | 0.021 |
| Notes | 3,987 | 9.659 | 0.181 |
| Equations | 39,831 | 73.637 | 7.499 |
| Mixed | 462 | 0.952 | 0.011 |

In five alternating pairs of full, scoped mixed-note builds, median CPU went from 17.34 to 16.50 seconds. Peak RSS went from 756 to 748 MiB, and the sampled JS heap peak went from 486 to 506 MiB. The first pair was profiled. The first three pairs used the earlier HTML-only variant and the last two also supported nodes with other child types. Each pair produced the same 82 files byte for byte with the asset version pinned. The same check passed on 52 math, 100 note and 118 transcript outputs. Transcript CPU went up in two of three whole builds, with large fluctuations even in startup. The traversal result applies to that operation only. I would not use these runs to predict end-to-end publishing time.

All 152 Quartz tests passed on the staged changes. The compiler reported the same three issues as the control, an unresolved chat usage alias and unused declarations in the task plan and Garden file explorer. The source hashes of the eight checked files matched the workspace after applying them. The next publication can perform a full rebuild because the renderer revision changed.

## Idle CPU and embedding scratch space

I collected 90 more samples between 07:43:09 and 08:28:50 UTC. The live tree used at least 7,468 CPU seconds in 2,741 seconds. Renderers accounted for 21.2%, Dashboard Node processes 18.7%, graphics 17.2%, Quartz 12.9%, the controller 6.8%, the shell 3.0% and ChatMock 2.2%. Time-weighted private working set was 5,194 MiB with a 7,433 MiB sampled peak. Compiler activity on the same machine put pressure on Windows memory during this window. These numbers must not be used as evidence of a RAM reduction. Over a separate 373-second thread sample, one renderer used 0.41 core, graphics 0.39, the main Dashboard service 0.36, the controller 0.13 and the Electron main process 0.05.

The Dashboard watchdog snapshots the last 24 requests roughly once a minute. Thirty-five snapshots typically covered only seven seconds each. In those windows the desktop called idle storage maintenance every 2.02 seconds at the median. A maintenance request took a median 274 ms with a p95 of 490 ms. This includes time waiting on disk. The estimate is for elapsed time, and the snapshots omit most requests.

For ChatMock I compared the default installed FastEmbed backend with both changes together, sleeping inference workers and returning idle scratch blocks after the last batch. The implementation uses [ONNX Runtime's arena shrink option](https://onnxruntime.ai/docs/get-started/with-c.html#memory-arena-shrinkage) only on a CPU session with its allocator enabled. The last-batch counter belongs to one iterator. Engine weights and the session remain shared. Models using other providers, single queries, parallel iterators and explicit run options retain their previous allocator behavior.

| Environment and matched pair | Settled private working set, MiB | Settled private commit, MiB | Peak total working set, MiB | CPU seconds over the whole query sequence |
| --- | ---: | ---: | ---: | ---: |
| Development 1 | 326.4 → 199.5 | 949.1 → 687.0 | 358.7 → 380.6 | 77.2 → 42.4 |
| Development 2 | 328.3 → 199.2 | 949.7 → 687.0 | 360.6 → 383.8 | 81.1 → 40.9 |
| Bundled 1 | 324.9 → 198.1 | 832.1 → 684.6 | 358.0 → 387.4 | 59.3 → 42.0 |
| Bundled 2 | 316.4 → 198.2 | 832.2 → 684.9 | 349.8 → 384.8 | 58.1 → 40.9 |

The additional 22–35 MiB of peak working set occurred during two concurrent long batches. Turning off the entire allocator made repeated requests substantially slower, so I dropped that approach. In a separate interleaved timing check with the same model, 32 queries and eight ordinary and eight overlapping batches per arm matched byte for byte within each environment. Mean CPU per ordinary batch dropped from 5.02 to 2.69 seconds in development and 4.54 to 3.06 seconds in the bundle. Median query wall time rose from 6.91 to 7.58 ms and 5.76 to 6.99 ms. Median batch wall time changed from 690 to 590 ms in development and 506 to 532 ms in the bundle. The ten embedding tests passed, including interleaved iterators, compatibility and idle lifetimes.

Reproduce with [bench-model-idle.py](../../qa/memory/bench-model-idle.py) and the existing BGE-small-en-v1.5 snapshot directory. Use one fresh Python process per arm for the Windows footprint check. Swap the order in the next pair.

```powershell
$python = "desktop/build-resources/runtimes/python/python.exe"
& $python -I -B qa/memory/bench-model-idle.py $snapshot default --footprint --rounds 2
& $python -I -B qa/memory/bench-model-idle.py $snapshot local --footprint --rounds 2
& $python -I -B qa/memory/bench-model-idle.py $snapshot paired --rounds 8
```

## Speech recognition and background threads

I compared five alternating pairs of full WhisperX runs, with fresh Python processes and a 64-second generated recording. The input, English small model, CPU int8 inference, batch of four, four threads and word alignment stayed the same. No network or microphone was available to the test. The complete result, including all 169 words and timestamps, matched in every run.

The managed Scriberr launchers now request [passive waiting for OpenMP workers](https://www.openmp.org/wp-content/uploads/OpenMP-API-Specification-5-2.pdf#page=627). They pass the setting to the same installed recognizer. The change is scoped to the speech service. The standalone development script respects an explicit override.

| Full replay | Default CPU s | Passive CPU s | Default elapsed s | Passive elapsed s |
| --- | ---: | ---: | ---: | ---: |
| 1, cold start first | 70.97 | 53.03 | 86.29 | 43.41 |
| 2 | 62.59 | 53.45 | 42.12 | 42.41 |
| 3 | 71.75 | 62.86 | 55.26 | 57.99 |
| 4 | 58.27 | 53.14 | 38.58 | 41.82 |
| 5 | 54.81 | 52.64 | 34.61 | 41.81 |

The median paired CPU reduction was 12.4%. Median paired wall time increased 4.9%, with four slower runs. Peak working set stayed around 2,784 MiB. In a separate warm transcription-only check, the median of ten calls changed from 33.12 to 25.42 CPU seconds and from 9.35 to 9.55 elapsed seconds. A one-millisecond [Intel block time](https://www.intel.com/content/dam/develop/external/us/en/documents/oneapi_fortran_compiler.pdf#page=2393) used 29.52 CPU seconds and 9.14 elapsed seconds. I chose the lower CPU cost. These durations are for background speech recognition, separate from restoring tabs.

All 34 desktop service tests passed. The full offline Cargo workspace suite passed with 701 top-level tests and five ignored tests. The supervisor also printed three nested child test results, excluded from the count. The tests used an isolated target directory and did not update an installed runtime.

## Native directory scan experiment

A Windows Rust program used the file metadata available while enumerating a directory. The caller launched a fresh child per scan, then sorted and hashed the same fields as the production Garden fingerprint in JavaScript. All digests matched, including Unicode paths and ignored subdirectories. Eight runs per case during other work gave these median elapsed times.

| Notes | Production JS, ms | Callback JS, ms | Rust child including launch and transfer, ms |
| ---: | ---: | ---: | ---: |
| 20 | 2.1 | 1.8 | 56.0 |
| 80 | 2.5 | 2.0 | 31.6 |
| 800 | 26.6 | 22.9 | 83.2 |
| 1,600 | 47.3 | 37.0 | 42.3 |
| 6,400 | 236.9 | 269.7 | 79.6 |

At 6,400 notes mean CPU was 385 ms for production and 29 ms for Rust including the child. The common small scans would pay for process launch, and the sampled route activity did not establish that large directory scans dominated a session. No new executable is needed. A separate inventory experiment with 1,606 files kept all redirected-path checks and returned identical records. A first callback rewrite increased CPU. Using native canonical path resolution instead saved about 14% in five trials. Both remain experiments.

## Upload activity after the restart

From 08:28:23 to 09:15:05 UTC, 180 live samples spanning 2,801.8 seconds counted 5,771 CPU seconds and a time-weighted 4,527 MiB private working set. Renderers used 24.4% of observed CPU time and graphics used 21.4%. Dashboard used 20.8%, publishing 13.3%, the runtime controller 8.4% and the shell 2.6%. This overlapped compilation, which put the computer under memory pressure. Different concurrent jobs and paging make direct comparisons with the earlier samples invalid.

Windows' [TCP owner table](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedtcptable) showed 3,714 distinct connection observations from Dashboard to one local controller listener in 49.88 seconds, versus six from the desktop shell. The sampler counts sockets first seen during the interval and can miss short-lived ones. It records no addresses or payloads. At 09:20 UTC a grouped count in the job ledger showed eight queued and one running document upload, plus nine queued and one running transcription. It did not expose document or account information. These observations informed the replay workload. They cannot identify the endpoint of every live request.

Each open view can follow a previously submitted upload. [The ingestion stream](../../dashboard/src/lib/runtime-v2/ingest-compatibility.ts) now shares in-flight reads only within the same user, Garden, conversation, job and operation. It retains each client's event cursor, cancellation, model, progress, usage and keepalive. Disconnected clients stop polling. A job that has never been assigned cannot have produced a worker checkpoint. On assignment or termination the reader drains the full history, including events committed between reads. After the first checkpoint it still reads the file each tick because the worker can update that file without publishing a new event.

For an unassigned job, [the queue check](../../dashboard/src/lib/runtime-v2/ingest-queue.ts) tests only whether the exact previously authorised status still exists. It checks all waiting jobs through one short read-only database connection per tick and returns a Boolean. A missing, different, busy or unreadable row falls back to the controller that tick. Only the authenticated controller supplies the actual status and event payload. The stream still checks every 200 ms and calls the controller at least once every five ticks.

An isolated Rust test executable used the real control listener, job store and authorisation code with a new database and no real workers. The client replayed eight unassigned and one running upload through the Dashboard code, starting each viewer 33 ms apart. Every trial ended with cancellation. The test checked identical progress, cancellation and end frames, excluding elapsed timestamps, and counted loopback HTTP calls and combined Node plus Rust process CPU. The Rust executable was a debug test build. These figures apply only to watching uploads. They exclude parsing and model inference.

| Views | Median HTTP requests before cancellation | Median CPU ms including cancellation | Median of trial p95 cancellation times, ms |
| --- | ---: | ---: | ---: |
| 1 | 373 → 82 | 773 → 305 | 184 → 219 |
| 4 | 1,459 → 112 | 2,618 → 368 | 246 → 216 |

Six alternating pairs per view count ran for 4.88 to 5.07 seconds. The one-view cancellation result prompted a wider timing sweep. All 85 focused tests passed, including ownership boundaries, locks, worker assignment, reconnects and independent cancellation. The comparison Dashboard was already compiling when this change was made, so the desktop sessions exclude it.

I then varied the cancellation point across 15 pairs, from 2.23 to 2.47 seconds. With the queue check alone, one-view median p95 still increased by 22 ms. The final change avoids another round trip for unchanged worker history. Rust [updates the worker sequence and appends the event in a single transaction](../../native/runtime-core/src/store.rs#L2576). The reader drains the initial history, follows new assignments or sequence changes, and drains to the end after any terminal status. It keeps reading announced checkpoint files independently. A terminal checkpoint cannot join a read started while the job was still active.

The final replay used the same 15 cancellation offsets per view count and verified all message digests. Medians were as follows.

| Views | Active requests | CPU ms including cancellation | Median of trial p95 cancellation times, ms |
| --- | ---: | ---: | ---: |
| 1 | 180 → 36 | 360 → 125 | 153 → 142 |
| 4 | 709 → 66 | 1,500 → 157 | 253 → 157 |

Median paired CPU ratios were 0.426 and 0.116. Short measurements vary with the scheduler. These results concern upload polling, separate from the idle-tab test. All 87 focused tests passed on the final source, including a held stale checkpoint and a checkpoint announced after assignment. All seven files matched the isolated test copy.

## GPU speech check

A later sample showed the real recognizer used CUDA, float16, batch size four and Silero. The earlier CPU results therefore describe the CPU fallback. I replayed the same 64-second synthetic sample through this CUDA path on an RTX 1000 Ada laptop GPU. All 169 words, their timings and the complete JSON digest agreed within the GPU runs. The CPU and GPU digests differ. This is a within-device comparison.

One cold run per configuration took 16.36 CPU seconds by default, 16.47 with passive OpenMP waiting and 14.03 with passive OpenMP plus [blocking CUDA synchronization](https://docs.nvidia.com/cuda/cuda-runtime-api/cuda_runtime_api/group__CUDART__DEVICE.html). Import time varied from 10.4 to 12.1 CPU seconds. Peak working set stayed between 2,112 and 2,114 MiB. The results are too variable to attribute any improvement to OpenMP on CUDA.

I also alternated six pairs of warm CUDA operations in one isolated process. Blocking synchronization reduced median transcription CPU from 1.437 to 1.109 seconds and alignment CPU from 0.649 to 0.531. Median elapsed time increased from 1.452 to 1.485 and 0.652 to 0.729 seconds respectively. All outputs matched. The test only changed that process's scheduling flags and reset them afterwards. I left the GPU setting unchanged in production.

## Recording history and recording status

[Recording status](../../dashboard/src/lib/scriberr/job-store.ts) previously loaded the transcript of every recording returned by a list query, even though the UI discards that field. Lists include up to 100 recent attempts plus older active uploads. The panel, single status request, media drive lookup, controller reconciliation and worker checkpoint now select summaries. A new visual analysis reads the selected recording's full transcript once when it needs word timings. It ignores jobs already in progress. Worker recovery and data storage still have the original full record.

The fixture held 90 completed recordings and 10 active recordings. Both versions ran the list route with the same file-backed SQLite data and a no-op worker callback, with manual garbage collection before each measurement. The test excluded the HTTP layer and actual media. Every returned JSON body matched within each fixture. Times below are separate medians. Heap is the temporary increase measured directly after the query, before the next collection.

| Transcript bytes per completed item | Alternating pairs | Process CPU ms | Elapsed ms | JS heap increase, MiB |
| --- | ---: | ---: | ---: | ---: |
| 339,384 | 9 | 31 → 16 | 26.67 → 22.60 | 29.42 → 0.29 |
| 814,520 | 11 | 63 → 47 | 64.11 → 54.07 | 70.19 → 0.29 |

All 154 transcription and worker tests passed in the checkout, including a SQLite view that counts every access to the transcript column and a second poll during visual analysis. The saved text remained available on the full retrieval path. This change came after the standalone Dashboard snapshot and is measured separately.

## Memory pressure and desktop validation

The two isolated standalones are built from source snapshots. An early copy excluded Next.js catch-all routes because their literal names contain three dots. Those pilots failed sign-in. I restored and verified the five missing files in both trees and recompiled. The baseline and revised app manifests each include all five endpoints and 816 total entries. The baseline TypeScript stage finished at 10:41 UTC. This is separate from checking the latest edits in the working tree.

A 4,096 MiB Node heap and a 4,096 MiB Turbopack setting did not cap native and other allocations. During the baseline compilation the Next process alone reached 17,684 MiB of private commit. The admission estimate had been 7,168 MiB. At 10:26:40, free system commit reached 3,710 MiB. Concurrent transcription interruptions were reported. I paused new builds and memory-intensive validation to protect queued work. None of the desktop pilots, partial builds or memory-pressure intervals are performance acceptance runs.

From 09:55:18 to 10:41:34 UTC, 180 samples of the user's desktop tree accounted for at least 4,402 CPU seconds. Renderers used 19.9%, publishing 15.0%, speech recognition 14.5%, Dashboard Node processes 11.5%, audio helpers 6.4%, GPU 5.8%, the controller 5.6% and Electron main 3.4%. Average sampled private working set was 5,038 MiB and the peak was 7,239 MiB. The comparison builds in this interval were outside the measured tree. Paging and interruptions make this an unsuitable before-and-after comparison.

The desktop test now checks browser navigation through the toolbar that owns the generated local site. It checks the current tab, generation and presentation revision. It ignores old state replayed on subscription, requires the shell to accept every command and verifies split membership changes before continuing. A restored site must still receive a trusted click and change its selection. The harness TypeScript check and 42 serial unit tests passed, including the exited-grandchild accounting check. The meter counted 2.156 CPU seconds against a fixture total of 2.108 seconds.

## Reading long chats

An offscreen answer used to trigger its whole chain of ancestor style and rectangle reads. Once the viewport or a clipping ancestor rules out an intersection, the visibility test now stops. It still handles read confirmation, native regions, positioned descendants, hit testing and same-origin frames on every scan. There is no stored geometry.

A synthetic headless Edge replay alternated eight pairs per row count with a scrolling viewport. The following times are median main-thread task time per scan. These are geometry tests only. All 66 checks of exact message IDs across positions, native covers and sizes matched. The native delivery, read-receipt and transcript-identity tests all passed, including scrolling a reply into view and moving a clipped reply to a fixed position.

| Mounted answers | Previous ms | Revised ms | Computed style reads at midpoint |
| ---: | ---: | ---: | ---: |
| 12 | 0.39 | 0.16 | 132 → 51 |
| 100 | 2.685 | 0.445 | 1,100 → 42 |
| 400 | 9.69 | 1.605 | 4,400 → 42 |

## Unread revalidation

The first desktop profile recorded about 905 KiB per large notification request. That trace grouped route variants so it cannot identify each individual request as an unread poll. Later captures separate the unread query. Of 182 overlapping three-second windows sampled on the source machine, 65 saw no change in the main database. The probe opened an existing WAL database read-only and queried only the SQLite change counter. These windows indicate opportunities for reuse and do not estimate the production hit rate.

In addition to the earlier HTTP validator, the read worker now retains one account-scoped digest and two counters per connection. It checks [data_version](https://sqlite.org/pragma.html#pragma_data_version) for writes by other connections and [total_changes](https://sqlite.org/c3ref/total_changes.html) for local mutations. It always reads again inside a transaction, on a missing or different validator, account change or revision change. Any answer subject to the companion timeout, including one still hidden, also disables reuse. No message bodies or targets are cached by the worker.

On a file-backed synthetic inbox with 5,000 replies, 13 alternating pairs measured median elapsed time of 19.68 ms before and 0.06 ms after for an unchanged validator. With 2,000 replies carrying 16 KiB of metadata each the result was 73.62 ms and 0.05 ms. In 23 pairs with an unrelated write on a second connection before every comparison, both versions did the full read. Median time was 23.78 ms and 23.37 ms for 5,000 replies, and 74.00 ms and 74.76 ms for the larger metadata. The response digests matched across five fixture sizes in both modes. All 80 tests passed including same-timestamp changes, local and external writes, rollback, account changes, timeouts and clock reversal. These figures measure the worker read only.

## Separate Hermes command workers

The original running gateway accumulated ten Python children by 10:56 UTC. Together those ten processes accounted for roughly 445 MiB of private commit. Only 71 MiB was resident during one sample under memory pressure. Each command line matched the built-in slash worker entry point. The observed process count alone cannot identify the originating client of each session. No chat identifiers, command arguments or message content were recorded.

Breadboard opens a session with `source: "breadboard"`. Its normal chat, tool use and tab switching paths do not call the gateway's `slash.exec` fallback. Both session initialization paths now defer creating that CLI subprocess until the first request which actually needs it. Two overlapping command requests share the same worker. Model changes refresh existing workers, terminal clients retain their original prewarming, and the gateway's close guard still handles sessions removed during startup. This does not evict an agent, unload a tab or change its timeout.

A Windows replay ran five alternating pairs of three fresh sessions, using a dummy agent and real CLI processes in an isolated offline home. The counters include both the Python virtual environment launcher and its child process. The table shows medians for command workers only, measured six seconds after initial setup.

| Measurement | Before | After |
| --- | ---: | ---: |
| Idle command helpers | 3 | 0 |
| Private working set | 129.83 MiB | 0 |
| Private commit | 138.27 MiB | 0 |
| CPU through idle | 1.91 s | 0 |
| First explicit CLI help command | 118 ms | 918 ms |
| Repeated help command | 15.7 ms | 16.9 ms |
| Private working set after one session used help | 132.07 MiB | 45.75 MiB |

All twenty help responses matched by SHA-256. The first explicit command pays for process startup. This experiment did not measure long-idle tab returns. The repository test wrapper passed 31 lifecycle tests and another 31 selected gateway tests on one worker, including close races, plugin commands and a simultaneous first request.

## Standalone Dashboard and the lean launcher

The isolated reference build completed at 11:11:56 UTC and verified 29,919 server modules. Both the reference and the candidate have 816 entries in the standalone route manifest, including all five catch-all routes missed by the first staging attempt. The earlier attempts with missing routes cannot be used to compare sessions.

An intervening local lean launch produced a new standalone Dashboard at 11:21:50 UTC with fingerprint `86f4e7bdb6c8472abac510e1f0b37301471d0569c3c0b3f25411a5defd2fbe8f`. At 12:49 UTC the repository cache check reported an exact match to the current Dashboard inputs. The desktop output and native binaries had been rebuilt at 11:22 and 11:23. This supersedes the earlier finding about the December 20 Dashboard. Before the requested restart the current app was already using the standalone launcher.

Between 12:50:09 and 12:56:46 UTC one passive process-tree observation took 375.9 seconds. This was during the transcription queue with no new performance build or desktop QA running. The app's services restarted during the gap. This period cannot be used for a controlled timing or memory comparison. A pause in Windows sampling alone does not establish a cause.

## Lean launch, process observations and test scope

At 13:03 UTC, after the transcription pause, the requested lean launch reused the existing standalone Dashboard. It recompiled the desktop and native binaries. The separate Qwen model process accounted for about 3.4 GiB of working set at 13:05 and sat outside the Breadboard process tree. After the later Windows reboot at 15:29 UTC, the lean supervisor started again at 15:33. All subsequent desktop tests used disposable QA profiles and left the running session open.

From 13:04:29 through 13:38:43 UTC, 142 samples of that first process tree showed an average private working set of 3,078 MiB and a maximum of 3,681 MiB. Observed process CPU totaled 3,318 seconds. ChatMock used 29.7%, renderers 25.1% and graphics 18.4%. The local embedding endpoint saw a burst of 158 requests early in that window. Counts came from the log without reading request bodies. The sampled tree omits work between observations by processes that exit before the next sample. Window contents, activity and process lifetimes changed after the reboot, so these numbers cannot establish a percentage saving.

Two compressed checks on the already compiled local lean build completed all 50 switches, search, typing, navigation, split view, note editing, minimize, restore and every return. The prefilled draft survived. Both PDFs returned to the saved offset with zero drift. The 8-tab measurement lasted 67.4 seconds and averaged 3,432 MiB of private working set. The 26-tab measurement lasted 103.4 seconds and averaged 4,406 MiB. These runs deliberately omit the full idle periods. A failed earlier Terminal input check and an interrupted D-drive startup are excluded. The Terminal check now requires a trusted click on the visible unobstructed search input, followed by its actual edit event, value and backspace. It records focus changes without recording the text.

The post-build Voicebox check on an empty offline model directory reached readiness in 3.94 seconds, using 108.4 MiB private working set and 593.6 MiB private commit. The model and voice response digest matched the previous trials. The serving interpreter never loaded PyTorch during standby or shutdown. Earlier trials with heavy competing disk I/O reached the detection timeout and loaded the full fallback. The idle footprint depends on the device probe completing.

## Terminal glass after a rapid visibility change

The dark Terminal changes the random color family every 20 seconds. At the reported time, the colors at 15:54:50 and 15:55:50 UTC were blue and purple. A visibility observer on each glass host was reading only its first entry. When Chromium delivered a hide and reveal together, the renderer continued drawing the wallpaper but skipped the lens until another intersection event. The opposite order could leave a hidden lens drawing.

The isolated browser test uses real intersection measurements with both transitions delivered in one callback. The wallpaper center moved from RGB (47, 61, 80) to (83, 63, 96). On the original component the lens stayed at (30, 49, 74) for both frames. Using the final entry on the single-host observers in GlassLayer, GlassLens and GlassPopup let the lens move to (64, 44, 84) with no focus event. In reverse order, it made zero canvas copies across the next color change. This reproduces the reported symptom in a controlled case. No trace of the original window's individual visibility events was available.

No timer, extra draw loop, color, filter, frame-rate or motion change was added. The six-file glass and wallpaper test set passed 28 checks. The existing hidden drawing, ring contrast and cross-tab checks passed, with zero channel difference at the nine sampled locations after a switch. The Dashboard type check passed with caching and emitting disabled. The two compiled comparison builds and the user's running app predate this source fix.

## Matched desktop window checks

Four 8-tab runs in A, B, B, A order captured the real WindowShell, each with a fresh local account, 100 chats and 10,000 seeded messages. Each captured Garden, Terminal, moving Terminal, PDF, split websites and Terminal after returning. These are native desktop captures at 1,802 × 1,140, 125% scale, 60 Hz with hardware compositing enabled. The default profile uses the light theme without random lighting. All 80 Garden return probes completed with zero outgoing or unexpected markers. Tab contents and clocks change even on an unchanged build.

| Raw changed pixels | A vs A | B vs B | A vs B, first | A vs B, second |
| --- | ---: | ---: | ---: | ---: |
| Garden | 38,457 | 31,391 | 41,364 | 25,764 |
| Terminal | 176,457 | 110,542 | 100,530 | 150,579 |
| Terminal in motion | 171,120 | 115,637 | 95,501 | 139,500 |
| PDF | 14,479 | 9,565 | 9,176 | 13,294 |
| Split websites | 10,102 | 9,643 | 10,327 | 10,059 |
| Terminal after return | 195,403 | 97,740 | 91,659 | 157,699 |

All four comparisons triggered manual review. In both cross-build PDF pairs, every changed pixel was within rows 0 through 103 of the shell. The PDF content was byte-identical after decoding. The other screens include motion and variable content, so whole-window pixel equality is unproven.

I compared pixels that were identical in both repeats on each build, then checked for changes over 32 levels in any channel between builds. In rows 154–1,079, excluding most window controls, the counts were zero for Garden, PDF and split sites. On Terminal, nine such pixels appeared around the greeting and eight after returning. In motion, 116 pixels differed around the greeting and shortcut outline. This filters out some moving elements, so it cannot detect every possible difference.

A separate dark-profile run used the regular appearance setting for the random-color wallpaper. The actual Terminal reported 26 glass surfaces on a 1,802 × 1,100 backdrop on both builds. Across 20 switches per build the 95th percentile time to the expected Garden pixel was 105.8 ms on A and 94.8 ms on B. The 95th percentile time through a real click was 158.3 ms and 119.7 ms. Neither completed run reported an outgoing or unexpected marker. An earlier baseline timed out during a marker check and is excluded. Its replacement used the same deadline and more detailed failure logging. The random palette was at a different point in each capture. These checks cover active switches, separate from the idle return workload.

## Settings and chat avatar

The Settings route reported React text hydration error 418 in the first 11 instrumented desktop launches across the three builds. For one fresh SQLite UTC timestamp at 16:34:51 UTC, the previous relative time helper rendered “1h ago” in Europe/Amsterdam and “just now” in UTC. The server and browser can also disagree near a minute boundary even in the same time zone. The Settings page now passes the server's render timestamp to the Garden, reliability and recent activity rows. The [helper](../../dashboard/src/lib/profile/relative-time.ts) reuses the chat timestamp parser and the existing display strings. There is no new timer.

A similar visibility ordering issue affected the chat avatar. Registration and cleanup of its observer now live beside registration of the canvas. A callback with a visible entry followed by a hidden entry previously triggered one layout and one copy in the next frame. The updated callback skips both and handles the reverse order too. After 180 covered frames the pose and theme still match the continuously presented instance. The 42 focused checks passed, including three time zones. The broader profile wiring suite still fails during import because the existing invite route it reads is absent.

## Second lean process sample

From 15:45:39 to 16:32:51 UTC the restarted Windows session averaged 5,041 MiB of private working set across 195 observations of the live Breadboard process tree. Peak usage was 6,421 MiB. Renderers accounted for 37.6% of the 3,264 observed CPU seconds and graphics for 20.9%. Together they averaged 3,228 MiB resident. This sample includes normal activity and overlapped isolated tests on the same machine. Its scope and machine load differ from the earlier sample.

## Rebuild and verification on the new Windows session

After Windows restarted at 22:55 UTC I launched `npm.cmd run desktop:dev:lean`. The launcher verified 30,000 server modules, the traced dependencies and the native modules before using the new Dashboard. The build completed at 23:10:08 UTC with fingerprint `f21948156d0a0d440277b214a40289d2bf8c343a07236dd697c4455cdff75bf7`. The desktop started at 23:12:54 UTC. This build contains the glass, Settings and avatar fixes above. The primary display changed to 1,920 × 1,080 at 100% scale, so comparisons with the earlier display are excluded.

Two isolated launches used that build and a disposable local account. Both used the real Electron window with the normal graphics path and the dark random-color wallpaper. Neither reported React hydration error 418. Each completed 20 Garden switch probes with no unexpected or outgoing marker on the first click.

| Check on the Terminal | Observations | Opaque samples with a large backdrop change | Lens stayed unchanged |
| --- | ---: | ---: | ---: |
| Kept visible for 50.3 seconds | 21 | 256 | 0 |
| Four quick returns | 4 | 11 | 0 |
| Visible for 26.3 seconds after an absence of 23.1 seconds | 11 | 142 | 0 |

The window had 26 lenses. The test compares 16 opaque sample locations across successive captures. All 16 changed on return. For the table a change of at least eight levels in any backdrop channel qualifies. The test uses actual elapsed time, no manual refocus and no injected colors. The checks exercise a specific failure mode, not every possible cause of a stale frame. The two local run IDs are `20261221231349-32272-be9a2b88` and `20261221232016-12052-6cc302f6`.

### Avatar rendering experiments

In the real Garden, each 15-second control interval drew 900 times. Process CPU was 6.84 and 5.46 seconds. Temporarily skipping only the image copy took 6.75 and 6.33 seconds. Skipping both drawing and copying took 6.42 and 6.65 seconds. Changing the source canvas from 300 × 150 to 60 × 60 took 11.21 and 5.91 seconds. These values cover Electron's processes during that interval. The run ID is `20261221232412-29068-6b24cca0`.

A separate fixed-sequence WebGL check with one visible and seven hidden instances measured 0.602 CPU seconds at the median for 176 frames. A different copy mode took 0.590 seconds and ranged from 20% faster to 11% slower across three pairs. Some other variants changed individual pixel channels. I kept the original visible drawing code.
