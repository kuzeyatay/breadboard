# Faster Garden returns

14 December 2026 · Windows · Electron 43.8.10 · 60 Hz at 125% scale

**Enable the indexed sidebar lookup. Keep the existing tab residency policy.** With eight files, one reusable view halved renderer and graphics commit just after visiting every file. After 50 switches the saving was 24.5% and the slowest 5% of clicks took at least 43 ms. Keeping four recent views helped on repeated switches but still slowed visits to older files.

## Reusing a viewer

The [Electron fixture](../../desktop/tests/fixtures/garden-pane.cjs) uses a blank host window and real WebContentsView guests. It mounts the [production file viewer](../../dashboard/tests/helpers/garden-pane.tsx) with its toolbar and styles. The [local server](../../dashboard/scripts/measure-garden-pane.mjs) uses a real Garden file store, temporary files, in-memory SQLite and a fixed synthetic owner. Each generated text file has a heading and 1,200 lines. The unrelated editors are stubbed. Content size measured 961 × 641. Hardware compositing was enabled in every trial.

The resident control keeps a document per file. One candidate binds files to one document per visible pane. The other keeps the four most recently selected views and reuses the least recently selected one. Only the test harness changes Electron view allocation. The optional product reader operates **within** the existing singular `/garden` file browser. It does not merge separate `/gardens` workspaces or change the tab manager.

Each trial opens the files in order, waits 3.5 seconds, samples, revisits every file, waits 1.2 seconds, samples again, alternates between two files 50 times with a 100 ms dwell and samples immediately. In a split the left file and its scroll position must stay fixed. For each action the driver checks the title, text, scroll and a file-specific border pixel in the target guest via `capturePage`. It then sends a trusted click directly to that guest and verifies the target. All 600 alternating switches passed. The driver excludes the app's tab strip, desktop hit testing, Quartz, full Next.js pages and real authentication costs.

[Measurements by arm and trial](garden-pane-2026-12-14.json) use median combined Windows private bytes of renderer and GPU processes in MiB. Time columns give pooled median and nearest-rank p95 from selection through verified click in ms. The two-pair cases reverse the run order for pair two.

| Files, panes | Pairs | Views | After revisits | After 50 switches | Revisit click | Repeated click |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| 2, 1 | 1 | 2 resident | 228.6 | 358.8 | 21.4 / 28.0 | 16.5 / 24.8 |
| 2, 1 | 1 | 1 reusable | 194.9 | 195.2 | 29.8 / 38.8 | 21.5 / 46.1 |
| 8, 1 | 2 | 8 resident | 435.8 | 511.9 | 16.8 / 29.1 | 16.7 / 26.4 |
| 8, 1 | 2 | 1 reusable | 217.8 | 386.6 | 23.5 / 63.2 | 22.2 / 43.4 |
| 8, 1 | 2 | 8 resident | 462.8 | 471.3 | 14.3 / 30.5 | 16.8 / 25.9 |
| 8, 1 | 2 | 4 recent | 354.6 | 412.4 | 29.8 / 57.0 | 16.7 / 26.1 |
| 8, 2 | 1 | 8 resident | 421.9 | 407.6 | 14.6 / 32.3 | 16.6 / 28.2 |
| 8, 2 | 1 | 2 reusable | 257.5 | 285.1 | 21.2 / 59.1 | 22.2 / 45.1 |

In the eight-file single-pane trial one reusable view reduced the renderer count from nine to two including the host. The server sent each body once in each trial. The reusable view required 58 metadata checks and the four-view alternative required ten. Even without transferring the body again, the first pixel sample missed the target 31 times across both one-view trials and zero times in their controls, counting all phases. Captures can change GPU allocation and timing. These short trials cannot establish a 15- or 30-minute saving, whole-app CPU improvements, or a 40% cut for the same 26 usable tabs.

## Keeping validated text views ready

The [second experiment](garden-retained-2026-12-14.json) retained up to eight read-only text views per pane, with a combined text budget of 1 MiB per pane. The original viewer and its text node were reused only after checking owner, revision and version. During the check the outgoing view could stay visible but could no longer receive input. The layered variant also asked the compositor to keep the two most recent views ready using opacity hints. It did not weaken the access check. Neither variant ships in the application.

The same eight-file test ran two reversed-order pairs per single-pane variant and one pair per split variant. The table shows control / candidate. Memory is the mean of the per-run renderer and GPU commit samples. The click columns use pooled nearest-rank p95.

| Variant | Panes | After revisits, MiB | After 50 switches, MiB | Saving after switches | Revisit click, ms | Repeated click, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Retained | 1 | 443.2 / 214.2 | 490.7 / 261.3 | 46.8% | 33.6 / 61.9 | 25.1 / 63.0 |
| Layered | 1 | 451.0 / 228.1 | 513.7 / 230.1 | 55.2% | 28.2 / 37.7 | 24.7 / 46.2 |
| Retained | 2 | 418.4 / 243.1 | 416.4 / 239.2 | 42.6% | 23.5 / 33.4 | 24.1 / 33.4 |
| Layered | 2 | 428.9 / 262.0 | 408.8 / 239.4 | 41.4% | 17.0 / 33.3 | 24.1 / 31.2 |

All 600 alternating clicks reached the correct document. The tests verified reuse on 58 returns per candidate arm, checked the fixed document and scroll position in splits and fetched each body once. The server handled 58 revalidations per single-pane run and 57 per split run. The split partner stayed open. In the single-pane layered comparison, repeated selection through DOM binding took 4.3 / 4.6 ms at p95, while the correct pixel took 23.4 / 44.8 ms. The delay appeared after binding. The layered arms needed seven extra first-pixel checks across the two single-pane runs and the controls needed none. Capturing pixels may affect this timing.

**Keep both variants off.** This short test shows a substantial saving for local text viewers at a cost to first clicks. It cannot establish how much a complete Garden workspace or all 26 tabs could save. Reproduce with `node dashboard/scripts/measure-garden-pane.mjs <new-report.json> 2 8 1 retained`. Replace the last argument with `layered` for the other variant or use `1 8 2` for a single split pair.

## Sidebar reads

[The lookup](../../dashboard/src/lib/conversations/garden-chat-window-store.ts) uses the existing SQLite index on session and message order to locate the latest nonblank answer. If the winning position is ambiguous it falls back to the original ranking for the batch. No transcript is retained across requests. Set `BREADBOARD_GARDEN_INDEXED_REVISIONS=0` on the next launch to restore the original lookup.

The [comparison](../../dashboard/scripts/measure-garden-rail.mjs) exercises the route's actual summary read, row mapping, active checks and JSON serialization in memory with fixed account and service fixtures. Each of 20 pairs alternates order and averages 12 requests per arm, or two on the longest history. Each result had identical JSON, including the default path. [Raw timings](garden-rail-2026-12-14.json) measure the local operation, excluding networking and rendering. Another isolated idle test was running.

| Sessions × rows each | Original median / p95, ms | Indexed median / p95, ms |
| --- | ---: | ---: |
| 1 × 0 | 0.101 / 0.232 | 0.092 / 0.127 |
| 1 × 2 | 0.102 / 0.140 | 0.088 / 0.106 |
| 8 × 8 | 0.295 / 0.448 | 0.169 / 0.300 |
| 32 × 32 | 2.704 / 4.339 | 0.548 / 0.956 |
| 32 × 256 | 17.227 / 18.778 | 2.152 / 3.029 |
| 8 × 64 with no answers | 0.203 / 0.491 | 0.221 / 0.283 |
| 12 × 64 ending in blanks | 1.894 / 2.801 | 0.326 / 0.704 |
| 256 × 4 | 4.889 / 5.932 | 3.031 / 5.541 |

The unanswered case cost about 18 microseconds more at the median. All eight p95 values fell. This supports a cheaper server read. Tab latency and total CPU require a separate application comparison.

## Early chat reads

The regular [chat route](../../dashboard/src/app/api/chat-sessions/route.ts) can resume delegated work. A hover or direct-link request could run this code before the user selected the chat or the sidebar finished confirming access. The early request now uses a separate read-only branch with an explicit marker. It accepts complete, unambiguous owner transcripts in private Gardens, estimates a maximum of 8 MiB of stored payload and allows one unclaimed response for up to five seconds. A new selection supersedes the last unclaimed request. Unsupported transcripts use the ordinary route on selection. A logout, newer revision or mismatched chat prevents the prepared response from being installed.

The [route fixture](../../dashboard/tests/garden-chat-restore.test.mjs) used SQLite query-only mode, drained queued storage reads and checked the write count, eligibility, hand-back calls and payload equality. The [selection tests](../../dashboard/tests/garden-prepared-reads.test.mjs) covered a superseded hover, a permission change and leaving during a response. These safety checks apply to the existing early read policy. Build with `NEXT_PUBLIC_BREADBOARD_FAST_RETURN=0` to skip preparation.

| Comparison | Ordinary median / p95, ms | Early median / p95, ms |
| --- | ---: | ---: |
| Complete 256-row chat, local route | 3.511 / 4.883 | 3.097 / 4.771 |
| Decline preparation and then load the same chat, local route | 3.668 / 4.645 | 4.859 / 7.015 |
| Inactive chat, simulated network timing | 78.39 / 93.77 | 42.87 / 52.34 |
| Known active chat, simulated network timing | 81.29 / 92.91 | 78.27 / 91.73 |
| Sidebar reports new activity, simulated network timing | 84.56 / 94.10 | 82.38 / 94.69 |

[Route measurements](garden-chat-route-2026-12-14.json) include request creation, SQLite, response serialization and parsing in 20 alternating pairs per case after warmup. Authentication and agent services are simulated. The second row charges both reads in series and shows the cost of a miss if the first request has yet to finish. [Callback measurements](garden-chat-prepare-2026-12-14.json) use a separate 30-pair test with fixed 25 ms and 35 ms waits. They use nearest-rank p50 and p95. Activity discovered after preparation started increased p95 by 0.59 ms. These measurements do not establish an improvement for every selection. Both series ran during warmup of a separate idle trial.

## Safeguards and rollout

- The [file reader](../../dashboard/src/lib/garden-files/reading-pane.ts) is opt-in at dashboard build time with `NEXT_PUBLIC_BREADBOARD_GARDEN_READER=1`. Its budget per pane is eight files and 1 MiB of UTF-16 text. [Each reuse](../../dashboard/src/lib/garden-files/read-private-text.ts) checks current ownership, file identity, visibility, revision and version. Only untruncated private text files up to 256 KiB are eligible. Editors, Spaces, Office, explicit assistant requests and other Gardens follow the ordinary path. Later hardening added a 15-second read timeout, an escape from slow selections, invalidation on entering Edit, and fallback for unsupported encodings. The timing trials predate that hardening.
- The [chat preview](../../dashboard/src/lib/conversations/garden-chat-window.ts) requires `NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW=1` at build time and desktop `BREADBOARD_TAB_RESTORE=1`. It can display twelve plain text rows around a verified message while the full history loads. The window response was 13,169 bytes versus 305,347 for the full 256-message fixture. Full history still loads, so this adds a request. Preview rows are inert and never feed edits or saves. The feature remains off pending visible frame and first-input measurements.
- The [desktop eligibility checks](../../desktop/src/main/tab-manager.ts) recheck document identity, session and recent input before sleep. The Garden and PDF adapters can veto unloading for pending work. Existing keep-loaded choices, warm set, idle delay, graphics and animation settings remain in force.

The focused checks passed for 53 dashboard cases, nine headless Edge reader interactions, 87 desktop cases, two native environment checks and five residency reporting cases. The desktop test compilation, Electron QA type check and TypeScript diagnostics on 13 dashboard files passed. These checks cover isolated fixtures and source behavior. There was no installation or restart of the user's application.

### Reproduce from the repository root

Use fresh output paths. The pane commands create visible isolated Electron windows on Windows. The Windows commit preflight must pass.

```powershell
node dashboard/scripts/measure-garden-rail.mjs desktop/.tmp/new-rail.json
node dashboard/scripts/measure-dashboard-switching.mjs desktop/.tmp/new-scheduling.json --chat-only --pairs=30
$env:BREADBOARD_QA_GARDEN_TIMINGS='desktop/.tmp/new-chat-route.json'
node --test --test-isolation=none dashboard/tests/garden-chat-restore.test.mjs
Remove-Item Env:BREADBOARD_QA_GARDEN_TIMINGS
node dashboard/scripts/measure-garden-pane.mjs desktop/.tmp/new-two.json 1 2 1 reuse
node dashboard/scripts/measure-garden-pane.mjs desktop/.tmp/new-eight.json 2 8 1 reuse
node dashboard/scripts/measure-garden-pane.mjs desktop/.tmp/new-four.json 2 8 1 recent
node dashboard/scripts/measure-garden-pane.mjs desktop/.tmp/new-split.json 1 8 2 reuse
```

See the [desktop measurements and upstream source review](renderer-commit-2026-12-14.md#fast-return-design) for the different cost of recreating full Gardens and PDFs.
