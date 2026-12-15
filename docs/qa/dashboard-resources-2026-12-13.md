# Dashboard resource checks

13 December 2026 · Windows · Node 24.14.1 · baseline `994d39ffe84c010b`

The checkout already contained 408 changed paths under dashboard source, scripts and tests. The baseline below uses Git for three specific modules whose relevant paths matched the initial working copy. These checks use synthetic data, isolated browser profiles and in-memory databases.

## What changed in the fixture

Run `node dashboard/scripts/measure-dashboard-resources.mjs` from the repository root. The script runs both versions of the actual TypeScript with fake services, canvas scheduling and session responses. It enables the candidate's presentation and cache switches.

| Workload | Baseline | Candidate |
| --- | ---: | ---: |
| Quota resolver calls for 100 preference-only requests | 100 | 0 |
| Debounce registrations for 100 hidden assistant scene changes | 100 | 0 |
| Animation frame requests during those hidden changes | 1 | 0 |
| Warm transcripts after 12 reads of 524,288 characters apiece | 12 | 7 |
| Estimated retained transcript bytes in that cache | 12,585,696 | 7,341,656 |

The debounce count includes cancelled registrations. The old capture already checked document visibility before rasterizing. The byte estimate counts UTF-16 strings and an allowance for JSON object overhead. A cache miss can increase later reads. No process memory, application CPU, frame delivery or physical return-time conclusion follows from this fixture.

## Rollout

- The preference poll skips the quota resolver. Actual voice requests still check the model. Idle goal reads stop scheduling a second database and state-file read. Active goals, streaming, user stop actions, notifications and recording retain their own paths.
- With no override, an explicitly selected owner Garden chat can fetch its transcript while the rail is loading. The rail request starts first. Its response must confirm the same owner and revision before use. Build with `NEXT_PUBLIC_BREADBOARD_FAST_RETURN=0` to restore sequential reads. The full value `1` also defers PDF outline and history work, which remains experimental.
- With no override, expired Settings responses, Hermes summaries and unclaimed speculative Hermes transcripts are released. Existing freshness deadlines, all 12 warm transcript slots and selected transcript updates remain intact. Build with `NEXT_PUBLIC_BREADBOARD_CACHE_BOUNDS=0` to restore lazy expiration. The full value `1` adds tighter byte and age limits.
- Presentation-aware timers use document visibility. Build with `NEXT_PUBLIC_BREADBOARD_PRESENTED_WORK=1` to include shell coverage, split panes and incoming tabs, and suspend assistant scene capture while covered. Visible capture parameters and clocks are unchanged.
- Build with `NEXT_PUBLIC_BREADBOARD_CACHE_BOUNDS=1` for estimated 8 MiB Hermes transcript and 2 MiB per-surface summary budgets, 8 MiB inactive Garden transcript budget, and 2 MiB Settings response bodies. Expired entries in the renderer are released even if never requested again. Active and saving Garden chats stay pinned. Older profile results share an 8 MiB budget with the newest result, which may exceed the budget alone to avoid repeated synchronous database scans. Results expire after the existing 30-minute maximum.
- The PDF experiment delays optional work until the requested page renders, with a two-second fallback. The selected chat still loads a complete transcript because persistence replaces the complete list. Its existing virtualizer mounts only the rows around the viewport.
- Desktop `BREADBOARD_TAB_RESTORE=1` and `BREADBOARD_TAB_SLEEP=1` exercise the document API after hydration. The eligible pages are Settings and Profile, owner-only Garden workspace chats with a selected durable thread, and standalone Garden PDFs. The cross-origin Quartz reader, embedded PDFs, temporary chats and unverified or busy pages have no eligible snapshot. An edited Settings page stays resident. Only bounded identifiers and position data leave the document. Account events, route or revision changes and user input disarm restoration.
- Start the dashboard watchdog with `BREADBOARD_RESOURCE_TRACE=1` for cumulative request counts, outstanding and peak requests, aborts, CPU microseconds, process listener and active-resource counts, and profile-cache counters alongside the existing memory sample. Use consecutive deltas. The rolling recent-request ring can overlap between samples and is unsuitable for rate calculations. The new counters contain no paths, chat IDs or user content.

## Matched handoffs and reads

The [switching harness](../../dashboard/scripts/measure-dashboard-switching.mjs) ran one unchanged pair followed by five alternating control and candidate pairs on Windows with Node 24.14.1 and headless Edge 159.0.4402.55. [All samples](dashboard-switching-2026-12-13.json) are retained with times rounded to hundredths of a millisecond. The two unchanged samples warm the harness and are excluded from the comparison. Each arm ran with its own browser context. Requests stayed inside the fixture. The PDF, pane, cache and selected chat tests exercised their respective switches separately.

| Metric | Control p50 / p95 ms | Candidate p50 / p95 ms | Result |
| --- | ---: | ---: | --- |
| Resident handoff | 13.1 / 18.3 | 16.7 / 19.4 | Keep covered polling changes off |
| Split handoff | 16.8 / 20.5 | 15.8 / 20.4 | No separate split policy |
| Waking a sleeping pane | 13.9 / 18.3 | 16.7 / 19.7 | Keep covered polling changes off |
| Revisit oldest of 12 prefetched chats | 0 / 0 | 11.1 / 14.4 | Keep byte eviction off |
| Navigate to a restored, ready PDF | 543.1 / 616.3 | 547.0 / 574.7 | Keep PDF deferral off |
| First PDF click to next ready page | 6.6 / 8.0 | 5.0 / 6.5 | All clicks accepted |

Each handoff row has 25 samples per arm. Each other row has five per arm, so its nearest-rank p95 is the maximum. All 180 first clicks including warmup were accepted in the handoff fixture. The Chromium renderer used the real tab lifecycle, activity hook and polling scheduler with simulated shell messages. The interval spans a shell signal, trusted Chromium click and the next animation frame observing the correct React button count. It measures neither physical Windows input nor displayed frames. A 30 ms test callback ran 164 times while covered in the control and zero times in the candidate. Resident and waking tails rose despite fewer callbacks. These runs cannot separate measurement noise from a small regression. No rendering allowance applies to switching.

Each PDF arm opens three documents using the actual viewer and worker. Across 36 loads, pending saves blocked sleep, the rotated target page restored its offset and zoom, and a late restore preserved the user's first edit. The ready check for the restored document was slower in four of five pairs. Tight transcript limits retained seven instead of twelve half-million-character entries. Each candidate revisit needed a thirteenth request while every control reused the first entry. The 0 ms readings are below the browser timer's resolution.

The selected Garden chat test uses the production read callbacks, a synthetic 256-message transcript and 25 ms and 35 ms waits for the rail and transcript. It measures from the first request through the selected transcript entering the state fixture. Overlap reduced the median from 84.2 to 42.44 ms in the initial comparison. The final implementation lets the rail start first and schedules the transcript in the next microtask. A [second matched run](dashboard-chat-2026-12-13.json) verified that request order and exactly two reads per sample. All five pairs improved, with median 88.51 vs 42.32 ms and maximum 91.73 vs 43.97 ms. The timers include host scheduling delays. Real database contention, authenticated page rendering and displayed chat latency are unmeasured.

The [expiry and rollback checks](../../dashboard/tests/dashboard-cache-expiration.test.mjs) ran the actual cache functions with a controlled clock. Both modes made 17 initial reads, zero additional reads at 4,999 ms, and 17 further reads after all deadlines. Expiration released the summary and twelve unclaimed chats at 5 seconds and the four Settings bodies at 5 minutes. A claimed transcript survived, accepted a streamed update and stayed warm. Only entries past their existing reuse windows are eligible. No fresh entry was evicted. The first focused suite passed 62 checks including default behavior, explicit rollback and the full opt-in.

### Garden active conversations and account changes

The [14 December safety follow-up](garden-reuse-2026-12-14.md#early-chat-reads) restricts early requests to a read-only server path and includes timing for a rejected preparation. The original measurements below predate this change.

The workspace now skips early reads for known active rows, changed history, pending or already resident transcripts and unavailable chats. If the rail first reveals live work after an early request starts, the client aborts the unclaimed response before requesting the authoritative transcript. That case can still start an extra request. Aborting the client cannot guarantee that server work stops. Account changes signalled by another window now invalidate a claimed body even when no storage event arrives. Once the read settles, the window releases its channel subscription and timer.

[Active and idle callback timings](dashboard-chat-active-2026-12-13.json) cover five preliminary pairs, a 30-pair repeat and a final 30-pair run with immediate subscription cleanup. Each series starts with an unchanged pair excluded from the comparison. The initial five-pair run showed a 0.99 ms median increase when the rail first reported activity. In the next two series the median instead fell by 1.27 and 0.17 ms. The active tail remained inconclusive, with a 0.05 ms improvement followed by a 0.27 ms increase. No tab, browser or live account was involved in this follow-up.

| Final 30 pairs | Control p50 / p95 ms | Candidate p50 / p95 ms | Slower pairs |
| --- | ---: | ---: | ---: |
| Idle owner transcript | 85.58 / 88.44 | 40.37 / 53.12 | 0 |
| Known active before selection | 86.46 / 89.87 | 86.05 / 88.06 | 11 |
| Rail first reports active | 85.50 / 88.97 | 85.33 / 89.24 | 13 |

All 64 focused Node checks passed after the follow-up. Coverage includes active-row cancellation, changed history, a cross-window account hint with no storage event, and releasing the subscription before unmount.

Run the following commands at the repository root with new output names. The second runs the Garden comparison alone.

```powershell
node dashboard/scripts/measure-dashboard-switching.mjs dashboard-switching.json
node dashboard/scripts/measure-dashboard-switching.mjs dashboard-chat.json --chat-only --pairs=30
```

## Document interaction timing

The existing renderer recorder exposes `window.__breadboardPerformance.records()` and `.report()` inside each document. Build with `NEXT_PUBLIC_BREADBOARD_PERF_TRACE=0` to disable it. The desktop lifecycle flags above control whether the shell asks a page to sleep or restore. Collect the records before closing the document. The new records contain fixed feature and stage names, an opaque sequence number, outcomes, times and contention counters. They omit the saved position, account, URL, revision and error messages.

| Feature | Measured interval |
| --- | --- |
| `document-restore` | First restore probe received by the hydrated document through the page accepting and applying the saved state. `owner-ready` marks the first matching usable snapshot. Retries share one interaction. A six-second diagnostic deadline covers an unresolved owner. |
| `document-sleep` | Background request through suspension of page work and completion of the page's cleanup callback. A safety veto counts as cancelled. |
| `document-wake` | Explicit or automatic wake through the synchronous resumption of page work. Duplicate acknowledgements and cleanup do not add records. |

These intervals exclude physical input, navigation before the first probe, subsequent network completion and frame delivery. Pair the results with shell and presentation traces. In particular, accepting a position does not guarantee that the next frame contains the requested PDF page.

## Return safety

The renderer accepts restore calls only for an identified active, incoming or visible split pane with a visible Chromium document. User input and account changes disarm pending probes. A composition in progress, an input whose focus cannot be restored, or a queued follow-up in any conversation keeps the document resident. An active goal keeps polling when resumed in a hidden page. A late GET or PATCH can restart the poll.

The Garden page checks the live rail, viewer, permissions and revision again after an early response arrives. A 30-second deadline covers headers and body and releases stalled requests for retry. A failed transcript write stays pinned until an acknowledged full save or delete. A restored chat position uses the mounted row's measured position. An estimate that has yet to mount gets another guarded probe. A forced Hermes summary refresh discards a superseded cached entry even if its replacement exceeds the byte limit.

The PDF page preserves rotation and horizontal position as a bounded numeric anchor alongside its page, zoom and vertical offset. Its default nested outline can reopen safely. Custom expansion, unsaved edits, local undo and redo history, and pending saves disallow release.

## Production PDF viewer smoke

Three consecutive runs of `node --test --test-isolation=none tests/dashboard-pdf-return-browser.test.mjs` passed from `dashboard` with headless Edge 158.0.4370.61, `NEXT_PUBLIC_BREADBOARD_FAST_RETURN=1` and renderer tracing enabled in the bundle. Each run generated the same 21,472-byte, 64-page PDF of simple colored shapes. Playwright intercepted all requests in an isolated browser context. The fixture uses the production viewer, PDF.js worker, lifecycle hook, save queue and progress bar. Desktop IPC, surrounding panels, the idle assistant marker, API responses and viewport layout are simulated.

The first page rotated the document, zoomed and scrolled on page 37. A simulated upload through the real queue prevented sleep until the save status settled. The page then slept and woke. A fresh document in the same browser received an older saved page of 3, then restored the captured viewport on page 37. The Next button opened page 38. A third document retained the first typed page number when a late restore arrived.

| Run | First lifecycle probe to application | Navigation to PDF.js render | Render to ready check |
| --- | ---: | ---: | ---: |
| 1 | 305.9 ms | 709.9 ms | 3.6 ms |
| 2 | 303.9 ms | 657.2 ms | 3.4 ms |
| 3 | 312.4 ms | 813.1 ms | 1.7 ms |

The render milestone comes from PDF.js's successful `pagerendered` event for the target page. The next check verifies a visible live canvas, an enabled page field, an idle progress indicator and the matching snapshot. The intervals in the first two columns overlap. The test only checks functionality. One exploratory run before fixing the fixture metadata and adding post-save sleep reached 1,085.9 ms to render. These samples cannot establish a p95, physical input timing, delivered frames, a speedup, or performance with scanned or large real files.

## PDF replacement lifetime

The [Garden PDF viewer](../../dashboard/src/app/gardens/%5BclusterSlug%5D/pdf/%5Bslug%5D/pdf-viewer-client.tsx) starts a separate PDF.js loading task after a tool edit or server undo. Closing the reader during this load previously left the replacement outside the original cleanup path. It could finish after unmount, reconnect a detached viewer or overwrite a later document.

The viewer now destroys an unpublished replacement when superseded, abandoned or failed. A stale continuation cannot publish the document, replace its outline or install a late undo response. After publication the worker stays alive until its own document has been captured for saving. Closing the viewer also aborts its PDF.js scroll listener and resize observer. Switching away from a resident reader does not trigger these changes.

If another edit arrives during undo, the reader preserves the current document for capture, upload or failed-save retry. The [server](../../dashboard/src/app/api/documents/%5Bslug%5D/source-pdf/history/route.ts) restores bytes and consumes the history entry before reporting success. The current reader updates the history count on that response even if displaying the returned bytes fails.

All seven [controlled replacement tests](../../dashboard/tests/pdf-reload-lifecycle.test.mjs) and seven [background save checks](../../dashboard/tests/pdf-background-save.test.mjs) passed. The replacement tests execute production callbacks with delayed promises and a simulated PDF.js worker. They cover stale success and failure, simultaneous replacements, worker rejection, a late outline, late undo bytes, history after success or failure, and new edits during undo. These checks cover ordering and ownership. They do not measure native memory, identify the contents of any live renderer or establish a reduction in switch time. The earlier browser timing run preceded this cleanup. The browser test then passed with the new default and separately with forced PDF deferral in the same suite as all 14 replacement and save checks.

## PDF saves during an outage · 14 December 2026

The [save queue](../../dashboard/src/lib/pdf-save-client.ts) previously kept the document's capture function after serialization. Closing the reader also waited for every upload for that URL to succeed before destroying the worker. An offline upload could keep successive closed readers alive indefinitely.

Each viewer now releases its worker as soon as its final snapshots are ready. The shared queue retains the exact bytes for reopening, ordered upload and retry. A failed serialization still needs the worker. Retrying the queue can now capture a later edit even if an earlier HTTP write is still failing. Reopening also retries the latest failed capture. An unresolved save still prevents automatic tab unloading.

The [matched probe](../../dashboard/scripts/measure-pdf-retention.mjs) used Node 24.14.1 on Windows and compared the queue at `994d39ffe8` with the revised implementation. Each arm ran ten edit and close cycles for one URL, forced three garbage collections while uploads failed, then restored connectivity and retried. The queue stayed reachable throughout. Two further runs reproduced the [raw observations](dashboard-pdf-retention-2026-12-14.json), including the complete write order.

| Observation | Before | After |
| --- | ---: | ---: |
| Document objects still reachable while offline | 10 | 0 |
| Document destroy calls while offline | 0 | 10 |
| Latest edit available for reopening | 10 | 10 |
| Edits written in order after recovery | 10 | 10 |
| Additional serializations on recovery | 0 | 0 |

This probe runs the actual queue with simulated PDF documents, one-byte snapshots and a synthetic upload endpoint. It mirrors each viewer's release condition and checks object lifetime using weak references. It cannot establish how much native memory a real document uses, how often failures occur or how much RAM the running desktop saves. The queued bytes themselves still consume memory during the outage.

All 20 focused Node checks passed, including out-of-order completion, a failed serialization behind an offline upload, a clean reopen and the production viewer teardown callback. The two headless browser checks also passed on 14 December. The background save test waited for the real PDF.js destroy operations, reopened from pending bytes and confirmed edits survived a busy response and a failed write. The return test restored the page and protected first input under both scheduling modes. Run these commands at the repository root.

```powershell
node --test --test-isolation=none dashboard/tests/pdf-background-save-ui.test.mjs dashboard/tests/dashboard-pdf-return-browser.test.mjs
node --expose-gc dashboard/scripts/measure-pdf-retention.mjs
node --test dashboard/tests/pdf-background-save.test.mjs dashboard/tests/pdf-reload-lifecycle.test.mjs dashboard/tests/pdf-save-retry.test.mjs
```

## Signed-out voice companion

The isolated desktop login run recorded 29 unauthorized voice preference requests, six unauthorized initiative call requests and two unauthorized narration relay requests. The persistent native voice window can be closed while Chromium reports a visible document. The call receiver now uses the native open state as well as document visibility. A closed window with no active call no longer competes with visible receivers.

An HTTP 401 stops the voice preference and audio timers and suspends the call receiver. Same-origin sign-in and sign-out signals carry no credentials or user identifiers. A window that was already open before login checks the session immediately, even when hidden. The separate narration relay retains its existing 60-second retry after authorization failures.

Six isolated voice checks and two navigation checks passed. The fixture executes the production authentication callbacks and React effects with synthetic bridge events, timers, HTTP, microphone and speech services. A closed companion made one preference request, zero call requests and retained zero recurring timers after the 401. On login the configured wake listener resumed, even while the companion stayed closed. An open receiver answered and acknowledged a simulated call. The checks include sign-in during a pending 401, sign-out during a successful poll, transient failures, and cleanup. No live microphone, account or audio service was used.

A separate isolated Electron run loaded the actual voice page and observed its initial preference request. During the next 30 seconds it made zero further preference requests and zero initiative call requests. The main page remained signed out and the voice renderer stayed open. This test did not cover the separate 60-second relay retry.

## Verification

From `dashboard`, run the following in a disposable test environment. Edge tests use a fresh browser profile with synthetic responses.

```powershell
node --test --test-isolation=none tests/signed-out-voice.test.mjs tests/auth-navigation.test.mjs
node --test --test-isolation=none tests/pdf-reload-lifecycle.test.mjs tests/pdf-background-save.test.mjs
node --test --test-isolation=none tests/dashboard-cache-expiration.test.mjs tests/dashboard-resources.test.mjs tests/performance-interaction-trace.test.mjs tests/notification-overlay.test.mjs tests/goal-card-refresh.test.mjs tests/settings-client-cache.test.mjs tests/hermes-performance-caching.test.mjs tests/transcript-cache.test.mjs tests/pdf-background-save.test.mjs
node --test --test-concurrency=1 tests/dashboard-watchdog.test.mjs tests/goal-runtime-recovery.test.mjs tests/goal-codex-parity.test.mjs
node --test --test-isolation=none tests/profile-stats.test.mjs
node --test --test-isolation=none tests/dashboard-resources-browser.test.mjs
node --test --test-isolation=none tests/dashboard-pdf-return-browser.test.mjs
node --test --test-isolation=none tests/notification-view-presence-ui.test.mjs tests/chat-notification-visibility-browser.test.mjs
node --test --test-isolation=none --test-name-pattern="viewing chats silences|messages received by voice" tests/voice-assistant-ui.test.mjs
```

The focused suite passed 60 checks in the default configuration and again with all three public resource flags enabled. The watchdog and goal suites passed 23 checks. The profile suite passed 37 with cache bounds enabled. Eight browser checks passed. The browser lifecycle fixture exercises a covered document still reported visible by Chromium, split and incoming states, single refresh, listener cleanup, successful offset restoration and refusal after typing the first character. It verifies the recorded outcomes for sleep, wake, a veto, a restore and a cancellation. The deterministic fixture repeats the visibility cycle 100 times and tests retries, timeouts, disabled tracing, callback failures and omission of saved fields.

The wider renderer lifecycle suite passed 17 of 24 checks with Node's TypeScript transformation and an extension resolver. Seven source-pattern assertions failed in unrelated Garden card, artifact cache, media attachment, PDF worker URL, title-bar listener, image studio and voice overlay files. Those assertions need separate review. The suite cannot be run directly on this Node version because a speech dependency uses extensionless imports and TypeScript parameter properties.

Real-account large chats, local PDF and Settings cold-return timing, the full 26-tab workload, packaged runs, high-refresh glass quality and long-session memory floors remain release checks. The fixtures do not authorize a more aggressive unloading policy.
