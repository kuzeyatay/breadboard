# Breadboard session resource measurements · 19 December 2026

[Component readings and comparisons](normal-session-2026-12-19.json) · [Paired session runner](../../qa/electron/specs/packaged-session/session.spec.ts) · [Acceptance checks](../../qa/memory/compare-sessions.mjs)

**Whole-session acceptance is open.** Use 30% less process-tree CPU time and 25% less time-weighted private working set as separate targets. Neither a microbenchmark nor a screenshot of a test component establishes either result. Preserve the current appearance and reject any measurable slowdown returning to a long-idle tab.

The comparison starts from a Windows working copy of `cd30728c8624797589008454fc35250e2cfe10a3` with local edits. The 09:44 UTC source inventory contains 7,572 file hashes, plus the Electron, runtime, dashboard manifest and SQLite binary hashes. Other work continued during testing. The revision alone cannot reproduce that working tree. Node was 24.14.1 and the local Electron dependency was 43.8.10. The isolated profiles use generated data only.

## 0. What is measured

The [packaged session](../../qa/electron/specs/packaged-session/session.spec.ts) uses the production renderer policy and a fresh signed-in local account. It seeds 100 chats with 10,000 linked messages and 20 nested notes per Garden. It opens the tab mix from a new window. This measures opening those tabs, separate from a saved-window restoration. It times local Terminal input and searches, website navigation, Back, split, a note edit, a PDF jump, a prefilled Garden draft, reading, minimizing, restoring, every return and 50 switches. It records startup through exit, verifying the data directory belongs to the test account.

| Tab mix | Gardens | PDF files | Terminals | Local sites | Plan | Settings |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Daily | 2 | 1 | 1 | 2 | 1 | 1 |
| Heavy | 9 | 4 | 2 | 9 | 1 | 1 |

The meter starts after profile setup and before launching the measured app. A Windows Job Object counts lifetime CPU even for short-lived descendants. Its parent driver is subtracted and the observer stays outside the job. The sampler records private working set, process start time, commit and GPU counters. GPU memory stays separate. The comparator integrates private working set over the sampled session using the elapsed time between adjacent readings. It checks the main process identity, completed actions, off-screen focus emulation, matched inputs and short or incomplete runs.

The report ranks processes by observed CPU and time-weighted private RAM. It identifies each process by PID and creation time, with a fixed set of categories and no saved command lines. The last observed CPU time for each process is a lower bound. CPU used after its final sample and by workers that start and exit between samples remains in the unattributed part of the job total. Page faults include soft faults. The job-level fault count includes the driver. The per-process fault counts exclude it.

The [comparator](../../qa/memory/compare-sessions.mjs) accepts a CPU median ratio up to 0.70 and a RAM median ratio up to 0.75. It reports per-pair shortfalls, spread, reloads and median and 95th percentile returns. A consistent increase in return cost across all pairs triggers review even when the resource gates pass. Also inspect individual slow cases against repeated identical builds. Include both reloaded and retained pages. A flagged or noisy result needs investigation before rollout.

The UI test deliberately leaves external agents, microphone input and due jobs to separate checks. Its 45-minute result alone cannot certify a mixed session. Repeat with the same local job schedule and deterministic agent tasks, then confirm normal service readiness, capture quality, voice and first use on a dedicated test machine.

## 1. Startup and background work

The following are component measurements. Timings refer to the named operation only. Reported heaps are changes in V8 heap usage. Worker peaks are process high-water marks. Neither measures sustained private RAM. Results from different rows cannot be added.

| Operation | Earlier | Candidate | What changed |
| --- | ---: | ---: | --- |
| Reopen 100 chats and 10,000 already linked rows | 129.5 ms | 7.35 ms | Validate links in SQLite and reuse repair statements. Preparations fell from 10,422 to 31. |
| Delegation probe, 10,000 historical replies | 78.9 ms | 0.78 ms | Look up recent assistants by time. The synthetic index build took 85.7 ms once. |
| Idle scheduled-chat worker | 1,968 CPU ms | 202 CPU ms | Read the due-job and unclaimed-reply state before loading the runner. |
| Idle review worker | 655 CPU ms | 218 CPU ms | Verify delivery eligibility and hour first. |
| Enabled reviews, one eligible account, no cards due | 952 CPU ms | 265 CPU ms | Keep the count of eligible users and check the due index before starting delivery. |
| Idle CalDAV worker | 593 CPU ms | 249 CPU ms | Use the same calendar and retry rules for the preliminary read. |
| Idle reminder worker | 609 CPU ms | 218 CPU ms | Check for a linked owner and defer messaging setup. |
| Rust controller, 33 services | 21.10 ms | 0.88 ms | Advance the ordered timers in one transaction. The longest observed write was 7.19 ms before and 1.81 ms after. |

The chat reopening test used nine passes. At zero messages the difference went the other way, from 0.75 to 0.88 ms. The worker comparison uses the previous dispatcher against the same source dependencies, one initialization and five new processes per operation. Scheduled-chat peak process memory was 200 MiB before and 91 MiB after. A due job, active delegation, locked database, missing schema, packed metadata or ambiguous history still uses the normal worker. Inbox polls have their own per-chat range index. Without it the global scheduler index caused a large regression on histories with many dismissed alerts. The separate review comparison seeded a future card and checked the same count of eligible users on each of five runs. At the first due millisecond the normal scheduler still chooses the card and handles delivery.

The controller measurement used five alternating pairs of ten sweeps on file-backed SQLite. A failed batched sweep rolls back as a unit. State is shared only inside one controller pass and only while local and external revision checks still agree. Incremental vacuum now advances the SQLite result set within its existing time budget. The Windows commit guard, service admission rules and deadlines are unchanged.

## 2. Tabs, Gardens and files

| Workload | Earlier | Candidate | Scope |
| --- | ---: | ---: | --- |
| 50 switches with 50 retained sites | 636 ms | 45 ms | Component test in headless Edge. Panes share appearance data and skip unrelated React work. |
| 50 unrelated tab updates | 50 commits | 0 commits | Combined home controls. Changes to the active target still update the toolbar. |
| Two loads of the same 512-note Garden | 33.2 MiB | 8.8 MiB | Post-GC JS heap across two independently imported production readers. Three alternating pairs. |
| 10 unchanged Garden summary updates, 100 chats | 10 commits | 0 commits | React in headless Edge. Input also stopped rescanning unchanged messages. |
| 10 activity polls with unchanged sessions | 10 commits | 0 commits | The two-second poll, changes to session state, renames and removals are preserved. |
| 500 released thumbnails of 128 KiB each | 62.8 MiB | 8.0 MiB | Retained JS heap. Active and in-flight previews remain pinned. |
| A saved 16 MiB PDF | 32 MiB | 0 MiB | Additional byte storage allocated to construct the response, excluding SQLite, transport and the reader. |

The Browser shares only overlapping reads for the same owner and storage backend. Edits invalidate stale reads. Notification reads also distinguish account, operation and database. A cancelled reader cannot cancel a different reader's request. The 5,000-note test observed one file-status read per note, including on warm graph visits. Folder listing uses the same walk. Reading progress and access checks stay request-specific. Ten identical focus events across 50 panes produced zero updates to the recent-search lists. An external reorder still reached all 50. The desktop reader parses the fallback list only if the primary store is missing or fails.

The workspace reuses its chat rows, file groups, selections and open folder tree until one of their inputs changes. The relative upload times retain their original refresh rate when the source list is open. A production React replay of the data calculations for 100 unrelated updates and 5,000 documents fell from 110 ms to less than 1 ms with folders closed and from 230 ms to less than 1 ms with them open. The replay checked equal output after changing the query, Garden, syllabus, document order, selection, folders and media. It excluded DOM work and painting.

Sharing the graph, raw text and pending scans avoids duplicate copies across Next bundles in one server. Short copied excerpts release the full normalized strings. A trial evicting warm raw text made the 1,000-note read take about 17 ms instead of 0.18 ms. The existing raw-text lifetime and Garden count remain. Saved PDF responses now pull bounded views from an immutable query result. A concurrent save does not alter an in-flight response. PDF page retention, range validation and the long-idle unload policy stay in place.

## 3. Long replies and history

One transcript projection supplies the message rail, jump list and conversation history. Time labels reuse formatters within a batch. Both the reader and the writer for the detached voice window continue to understand complete snapshots. A client that opts into tail updates keeps its existing prefix and receives the replacement suffix. A gap requires an authoritative snapshot. Status checks still run for each spoken update so that Stop takes effect without waiting for the next polling interval.

| Local replay | Earlier | Candidate |
| --- | ---: | ---: |
| Public voice text retained after 5,000 four-byte additions | 50,620,000 bytes | 20,122 bytes |
| Detached window, 100 prior 1 KiB messages, 5,000 updates | 547 CPU ms | 47 CPU ms |
| Voice status lookup for 5,000 additions with a 32 KiB dispatch record | 201 ms | 12.6 ms |
| Event pump, 1,000 thinking updates with 32 KiB of existing metadata | 703 CPU ms | 250 CPU ms |
| Unchanged artifact checks, 5,000 in the same fixture | 5,000 preparations | 1 preparation |
| Cold history-vector array buffers, 10,000 rows of 384 values | 18.36 MiB | 3.70 MiB |
| History-vector search after one append, compared to a full refresh with the same invalidation rules | 60.2 ms | 5.62 ms |

Only cumulative public voice text can supersede an earlier frame. Draft additions, other event types, tool boundaries and final events stay ordered. Slow subscribers share replay data and resume on demand. A connected fast reader can still receive every snapshot. The replay size is a retention measurement, separate from delivered bytes, speech processing and model latency.

The event pump commits the activity label and its thinking text together. The separate Garden mirror still receives its original fields in the same transaction. The replay used five pairs on temporary WAL databases, the actual event loop and simplified row schemas. The handoff test reads the message at emission and counts one canonical update per accepted event. The artifact statement is reused per connection. It executes on every check and never caches rows.

The [text index benchmark](../../qa/memory/bench-history-index.mjs) used five alternating pairs with 100 chats and 10,000 messages. The indexer checks timestamps first, fetches changed bodies in row order and moves text into FTS5 within SQLite. Unchanged queries take no write lock. The auxiliary index used 288 KiB on disk. A small edit list is capped at 64 identifiers, with a set-based update for larger imports.

| Text indexing operation | Earlier | Candidate |
| --- | ---: | ---: |
| Warm check, 512-byte messages | 5.42 ms | 1.80 ms |
| Cold index, 4 KiB messages | 1,438 ms | 743 ms |
| JS heap growth during that cold index | 44.56 MiB | 0.046 MiB |
| Warm check, 4 KiB messages | 118.09 ms | 1.82 ms |
| One edited long message | 116.32 ms | 2.13 ms |
| Write 1,000 short edits | 8.25 ms | 10.34 ms |
| Index those short edits | 31.84 ms | 18.26 ms |
| Index 1,000 long edits | 332.92 ms | 118.06 ms |

The history-vector cache checks committed writes, including writes from other connections, in a consistent read transaction. The old cache missed the append and deletion cases. Cold RSS growth in one file-backed comparison was 40.3 MiB versus 7.4 MiB. Repeated warm vector-only lookups did not get faster. The ratio of paired timings was 1.07 in one 100-pair run. Keep that cost visible when evaluating the end-to-end search.

A subsequent test compared exact matrix allocation with limited space for appends. Only a growing matrix reserves extra room, capped at one eighth of its rows and 128 KiB. Readers already waiting for an embedding keep their original row count and prefix. For 10,000 rows, the median change in array buffer usage during a new search after an append went from 3,882,700 to 83,104 bytes. Cold allocation grew from 3.70 to 3.74 MiB to hold IDs above 32 bits. The median time after an append went from 9.84 to 5.02 ms. This separate trial uses the incremental reader in both arms.

## 4. Terminal appearance

The shipping wallpaper painter and glass engine stay unchanged. Reusing the painter's temporary arrays did not beat the variation in paired identical-code trials. A different canvas copy operation sometimes increased CPU work. GPU timing put considerably more work in the lens shader than in copying or uploading wallpaper pixels. No color-depth change, frame cap change, new renderer limit or more aggressive tab eviction was adopted.

The [fixture comparison](../../dashboard/scripts/glass/compare-pixels.mjs) covered light and dark themes, normal and reduced motion, two viewport sizes and 100% and 125% scale. Forty fresh-viewport control comparisons were exact. Live resizing sometimes changed a few channel levels near the navigation bar even with the same code. A 100-cycle hide and restore test did not grow the tracked WebGL object counts. These are isolated graphics checks. They do not prove parity for the desktop application.

A headless Browser component fixture omitted the real combined Dashboard and shell. Its screenshots were discarded as visual evidence. A separate signed-in web capture used the existing **18 December** standalone Terminal bundle. It confirms the real route in that older build, without a desktop tab strip or the current source edits. Neither capture is a reference for accepting the candidate.

The [session views check](../../qa/electron/session-views.ts) uses the packaged window's own unified compositor. It checks visibility of the intended guest or both split guests, waits for the combined Dashboard, search, dock, wallpaper and fonts, and records the Garden, Terminal, moving Terminal, PDF, split and returned Terminal. Colored markers for first-correct-frame measurements appear only after clean captures. The comparator rejects visual runs as timing evidence. These live captures still require matched data, time and animation phase for pixel comparisons. No desktop or monitor capture is needed for these window checks.

## 5. Language and search

The [Rust replay](../../qa/memory/replay-garden-scores.rs) used the same inputs as the TypeScript scorer and compared every output. All 10,000 scores matched exactly. In one run the arithmetic took 6.8 ms in TypeScript and 3.0 ms in optimized Rust. Another took 10.7 and 2.8 ms respectively. Both figures exclude loading and crossing the language boundary. The original broad search was 83.8 ms and the revised TypeScript search 71.4 ms in the second run, including SQLite and retrieval. The read-only path kept its top 60 results. The native calculation alone could only address part of the cost. No new runtime or native dependency was added.

The wider test used 10,000 longer passages with shuffled embedding order. Broad reads in libraries with both existing indexes now join scoped chunk identities to content hashes by row number. A 2,048-row lower bound leaves small libraries on their previous plan. No index is built during a search. The earlier reader took 114.6 ms and the revised reader 75.7 ms. The same 10,000 scores matched in the local Rust replay, which took 2.85 ms against 6.13 ms for TypeScript arithmetic. A separate trial fetching qualifying identities one at a time regressed when scores tied and was discarded. This follows the input replay approach in [Rust Anything](https://github.com/erkamyaman/rust-anything). The tool was not installed.

In the separate cross-Garden ranking path, each query and page is centered once per Garden. Page buffers are reused and impossible matches are eliminated before retaining word maps. The word frequencies still include all documents. An isolated five-Garden, 1,000-page case gave 258 MiB peak process memory before and 173 MiB after. Dense, no-match, small and single-probe cases were checked for identical results.

A shell rewrite would still have to render the same documents, retain editable tab state and run the same services. The archived [renderer trials](tab-events-2026-12-15.md) found delays from limiting renderer processes. The [allocator trials](allocator-caches-2026-12-15.md) found small, inconsistent gains. The current controller already uses Rust. Its transaction reduction gives a useful, independently measurable change without replacing the UI.

## 6. Reproduction and release checks

The checked-in [component benchmarks](../../qa/memory/) run with Node 24 and the dashboard's installed SQLite dependency. Use disposable files and a separate process for each timed arm. A previous single module supplied as an argument must be compatible with the surrounding dependencies. Use separate source trees when interfaces differ. Run the chat reopening and idle worker checks in each tree. Use an unchanged copy of the benchmark driver in both.

```powershell
node --expose-gc qa/memory/bench-chat-reopen.mjs
node qa/memory/bench-idle-workers.mjs
node qa/memory/bench-idle-workers.mjs --settled
node qa/memory/bench-idle-workers.mjs --reviews
node qa/memory/bench-scheduled-probe.mjs
node --expose-gc qa/memory/bench-garden-sharing.mjs
node --expose-gc qa/memory/bench-inactive-data.mjs
node qa/memory/bench-history-index.mjs
node --expose-gc qa/memory/bench-history-search.mjs
node qa/memory/bench-garden-ranking.mjs
node qa/memory/bench-garden-ranking.mjs --wide
node qa/memory/bench-voice-transfer.mjs
cargo test --manifest-path native/Cargo.toml --locked --release -p breadboard-runtime-core --lib benchmark_service_timer_sweep -- --ignored --test-threads=1 --nocapture
```

For the optional comparison, compile the standalone score reader with `rustc --edition 2021 -O qa/memory/replay-garden-scores.rs -o .qa-results/replay-garden-scores.exe`. Pass the earlier `semantic-vectors.ts` path and the local executable path as the two arguments to `bench-garden-ranking.mjs`. Its timing covers scoring preloaded inputs only. No package loads this program.

To run the desktop checks on Windows, set `BREADBOARD_QA_PACKAGED_EXE` to the absolute path of the intended test executable. Run `npm.cmd run qa:electron:packaged` first. Use a disposable account, a dedicated display and identical GPU, scale, theme, refresh rate and power settings. Preserve the commit reserve. Do not select a different package when the intended one is missing.

```powershell
npm.cmd run qa:electron:typecheck
node --test --test-concurrency=1 qa/electron/run-qa-options.test.mjs qa/memory/session-profile.test.mjs qa/memory/session-sampler.test.mjs qa/memory/compare-sessions.test.mjs qa/memory/compare-session-views.test.mjs
$env:BREADBOARD_QA_SESSION_TABS = '8'
$env:BREADBOARD_QA_SESSION_VIEWS = '1'
npm.cmd run qa:electron:session
Remove-Item Env:BREADBOARD_QA_SESSION_VIEWS
npm.cmd run qa:electron:session
```

Repeat for 26 tabs. Retain the reported `session.json` paths in launch order. For each tab count compare an unchanged build against itself with `node qa/memory/compare-sessions.mjs --aa` followed by the two paths. Compare independent builds with the same command without `--aa`, followed by at least five pairs in the order A B, B A, A B, B A, A B. A is the baseline. Compare the separate `views.json` windows at both scales and themes, including motion, fonts, gradients, resize, Back and split. Inspect the 15-minute PDF offset, the 30-minute draft, the first click and first character after each return. Repeat the 30-minute uninterrupted reading test separately.

Run `node qa/memory/compare-session-views.mjs --aa first/views.json repeat/views.json` for two distinct runs of the same packaged build. Then omit `--aa` and supply the two different builds. The [window comparison](../../qa/memory/compare-session-views.mjs) validates the capture list and file checksums and compares the decoded pixels of each whole window. A difference in any channel, a stale frame or an unexpected color sample requires review. It reports the changed region and the 95th percentile time to reach the first correct Garden frame and click. A moving wallpaper, clock or user-specific content can differ without a code change. Establish that variation with the same package and match time and content before drawing conclusions.

Run `npm.cmd run qa:memory:services:burn` only with the intended package and an isolated display suitable for Recall. Confirm a fresh successful receipt for that build before `npm.cmd run qa:runtime-v2:burn-in`. Repeat the interactive cycle over six hours and verify no rising memory floor or lingering children after exit. The two contract validation scripts do not run the burn tests.

### Validation status

- **Focused checks.** The final combined Dashboard run passed 924 tests across 125 files with no skips. A previous 126-file run passed 922 of 923 tests. The one failure compared the resting shortcut grid with a hovered button, which both versions raise two pixels. The test now moves the pointer out before measuring the resting button. The earlier run also covered the separate voice shortcut fixture that writes images. Three additional artifact lifecycle tests passed separately.
- **Broader Dashboard suite.** During implementation 14,190 tests passed, 132 failed and 35 skipped. Replaying the saved source with the required test assets reproduced 115 failing test names. Fourteen other failures passed after fixes to older-schema handling, selection and test fixtures. Three others involved the vendor editor, progress-note markup and a connection-provider assertion in areas under separate development. These counts describe the earlier full run. A matching name alone does not establish that the cause was identical.
- **Desktop and Rust.** The desktop test build passed, as did 891 desktop unit tests, 35 focused desktop checks and 567 active Rust core and CLI tests. The Electron QA type check passed. The two Rust service files received additional edits after the full Rust run. Nineteen session harness checks and the service and runtime contract suites passed. These checks do not launch the long service burns.
- **Build limitation.** No matching packaged executable was available. The Windows preflight required 18,489 MiB free commit for the smallest supported standalone build, including the 11,321 MiB reserve. A check at 14:58 UTC reported 13,096 MiB. No user processes were stopped or memory protections relaxed. The fresh paired application measurements, long idle return comparison, full-window comparison and six-hour trials remain open. Whole-session percentages and remaining CPU seconds or MiB cannot be inferred from these component tests.

### Rollback

Keep the previous binary and working-copy snapshot for each comparison. Test the previous dispatcher, history reader, browser and Garden code in an isolated profile before rollout. The added SQLite indexes are auxiliary and the history-vector revision counters contain no message text. No message data needs deleting or downgrading. The Rust controller has a single-service path with `BREADBOARD_RUNTIME_BATCH_STATUS=0`. Verify it reaches the runtime process. Old voice clients receive full snapshots and old hosts can still supply them. No graphics rollback is needed because the experimental painting changes were discarded.
