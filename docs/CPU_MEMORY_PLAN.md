# Breadboard desktop CPU and memory plan

13 December 2026 · Implementation and release criteria · Windows desktop first

**Keep the experience of the current build while spending less on work the user cannot see.** Start with duplicate service work and hidden pages. Improve restoration before changing when tabs unload. Keep the existing foreground rendering quality throughout.

The first delivery establishes a repeatable comparison and removes duplicate background work. Leave the offload policy unchanged until fast return and state recovery pass on real Gardens, chats, PDFs and websites.

**Completion target updated on 15 December.** A reduction of roughly 30% in combined renderer and graphics private commit in the real Breadboard app is sufficient. Show the measured percentages at 15 minutes, 30 minutes and after revisiting all 26 tabs. A short test or a run of the isolated QA build alone cannot establish this result.

**Settings decision on 15 December.** The measured increase in first-click p95 from 30 to 62 ms was accepted for the default-on Memory Saver. The historical 40% condition for doubling first-click p95 remains in the raw comparisons for context. The separate 5% Liquid Glass allowance, state recovery, correct pixels and protection of user work still apply.

### Implementation status

**The development app reached the approximate memory goal with all tabs in use.** Savings were below 30% after idle unloading. Memory Saver is on by default and can be turned off in Settings. The [measured results](qa/development-renderers-2026-12-15.md) separate renderer and graphics commit from total application commit and private RAM. The tests used disposable profiles. Packaged release checks remain open.

| Area | Implementation and evidence | Remaining decision |
| --- | --- | --- |
| [Development app](qa/development-renderers-2026-12-15.md) | Renderer and graphics commit fell 24.2% at minute 15, 24.4% at minute 30 and 34.6% after revisiting all tabs. First-click p95 rose from 30 to 62 ms. Idle CPU time rose 11.1%. | Enabled by default with a [Settings switch](qa/development-renderers-2026-12-15.md#settings-and-startup-verification). All 26 returned documents passed the final identity check. [Liquid Glass](qa/development-renderers-2026-12-15.md#liquid-glass) held 59.9 FPS in both themes. |
| [Pending browser saves and printing](qa/page-output-2026-12-15.md) | The idle check protects the source website during the save dialog, write and print callbacks. A real Electron save passed four times. | Enabled in source. Print callbacks were simulated. Other page-dependent transfers still need verification. |
| [Long renderer comparison](qa/renderer-soak-2026-12-15.md) | On the rebuilt QA dashboard the trial saved 18.8% after 30 minutes idle and 31.0% after 26 returns. First-click p95 rose from 31.2 to 64.7 ms. | The development desktop comparison above determined the default. |
| [Standalone module coverage](qa/standalone-chunks-2026-12-15.md) | The rebuilt dashboard still omitted six modules. The new packaging step supplied all six from the same compiler output. A read-only check confirmed all 29,222 names and the six affected files' bytes. | For the QA build the step ran separately. Verify a fresh production build with the step integrated. |
| [Page controls on tab switches](qa/page-tab-updates-2026-12-15.md) | Four components each went from 50 React commits to zero over 50 selections while the store received all 50 updates. Anchor checks, caption ownership, loading reports and restore tickets passed. | Enabled in dashboard source. Confirm CPU, memory, hardware glass and input costs in a rebuilt desktop. |
| [Hidden browser controls](qa/hidden-browser-2026-12-15.md) | Within each of two 26-tab windows, updates to the controls fell from 102 to eight per 100 switches. First-click p95 rose by 10.1 ms with normal processes and by 13.1 ms with shared renderers. All 72 website returns passed. | Keep the filter off. Switching CPU rose 7.5% with normal placement, and both configurations showed the first correct pixel later at p95. |
| [Timing the shared renderer](qa/switch-timing-2026-12-15.md) | In a new matched pair, synchronous activation stayed near 2 ms at p95. First-click p95 rose from 46.8 to 77.1 ms and the first correct pixel from 38.8 to 76.4 ms. Combined commit fell 33.0% after settling. | Keep the process limit off. Prioritize work queued on shared renderers and verify presentation separately from the background driver's response. |
| [Sleeping PDF pages](qa/sleeping-pdf-2026-12-15.md) | Ten matched pairs released five distant canvases, about 12 MiB of estimated pixel storage per test document. The next click stayed near 5 ms, but jumping back to page 6 took 44.5 ms instead of 4.0 ms at the median. | Keep trimming off. Distant navigation slowed and Windows commit savings remain unverified. |
| [Inbox view checks](qa/inbox-view-reads-2026-12-15.md) | A 100-notification list used 11 storage reads instead of 1,100, with the same 11 read decisions. The new reader also prevents entries from other windows accumulating in the local list. | Enabled in dashboard source. The attendance heartbeat and read receipt retries are unchanged. Verify whole-app costs on the next standalone build. |
| [Fewer processes with smaller JavaScript heaps](qa/renderer-combinations-2026-12-15.md) | Three 26-tab trials saved 31.0–34.8% of renderer and graphics commit one minute after switching. First-click p95 rose from 31.4 to 66.4–78.7 ms. Skipping 701 background sends still left switching CPU above the normal control. | Leave these combinations off. All exceeded twice the control latency and none reached the memory requirement. |
| [Chromium allocator caches](qa/allocator-caches-2026-12-15.md) | Two separate cache reductions each saved 35 MiB of renderer and GPU commit a minute after switching. After revisiting all tabs, the smaller thread cache saved only 10 MiB and the smaller ring used 13 MiB more. | Leave both overrides off. Neither showed a substantial sustained saving. The [30-minute comparison recheck](qa/rebuilt-residency-2026-12-14.md#first-click-allowance-rechecked-on-15-december) quantifies the remaining gap on the previous build. |
| [Hidden guest layout](qa/guest-layout-2026-12-15.md) | With 25 embedded pages in each launch, skipping hidden content used 277 MiB more renderer and GPU commit a minute after switching. Collapsing hidden pages used 5 MiB more. The 25 viewports and nine site scroll positions survived every return. | Leave both changes off. Time to the first correct pixel rose in both trials and the collapse test saw one unexpected marker sample. |
| [Idle renderers and GPU](qa/idle-renderers-2026-12-15.md) | Across four 26-tab traces, on-demand CAD checks reduced timer callbacks from 11,363 to 1,893. With Terminal selected, combined commit changed from 3,596 to 3,593 MiB. All 26 tabs stopped animation callbacks when minimized, while the control still committed 3,577 MiB. | Enable on-demand checks only for blank pages. The isolated preload went from 12 to zero idle callbacks in 1.2 seconds with correct mouse and pen activation. Changing every loaded page gave mixed CPU and pixel results. |
| [Garden document refresh](qa/idle-renderers-2026-12-15.md#garden-document-refresh) | Fifty focus changes still checked the disk-backed listing each time. The empty-list browser fixture went from 50 additional React commits to zero. Changed folders, notes and reading progress still appeared. | Enabled in source after the desktop measurements. Verify alongside the upload change in the next standalone and packaged runs. |
| [Garden focus checks](qa/tab-events-2026-12-15.md#returning-to-a-garden-with-no-pending-uploads) | In a browser fixture, 50 focus reads of an unchanged empty upload list caused zero additional React commits, down from 50. The next focus still discovered a new upload. | Enabled in source after the standalone measurements. Check the effect alongside live document and unread updates in the next build. |
| [Sharing tab updates inside a page](qa/tab-events-2026-12-15.md) | Across two matched pairs, 100 synthetic first clicks per policy gave a pooled p95 of 41.1 ms with separate callbacks and 32.8 ms with a shared callback. Settled renderer and GPU commit fell 1.04% and 0.37%. | Enabled in dashboard source. Whole-tree CPU for 100 switches was nearly unchanged. Correct-pixel p95 and Terminal returns varied. Physical input and packaged parity remain open. |
| [Tighter renderer limits on the rebuilt dashboard](qa/tab-events-2026-12-15.md#fewer-renderer-processes) | With all 26 original documents and normal background focus, requests for four and six processes left 12 and 15 renderers. They saved 34.75% and 32.27% after settling. First-click p95 rose from 28.7 ms to 91.4 and 53.5 ms. | Keep these options off. Switching CPU increased in both trials. The conditional 2× limit requires 40% savings at all three long-run checkpoints. |
| [Renderer sharing and background updates](qa/renderer-updates-2026-12-15.md) | Keeping the requesting page informed while skipping unrelated updates removed 716 sends in 50 switches. Switching CPU dropped 32.8% compared with aggressive sharing alone. Against normal placement the combination saved 36.89% of settled renderer and GPU commit. | Keep these options off. First-click p95 was 128.9 ms versus 32.2 ms and CPU during switching exceeded normal placement by 7.9%. |
| [Preparing fewer page tiles](qa/tiles-2026-12-14.md) | A minute after 50 switches, renderer and GPU commit rose 76 MiB with tracing and 54 MiB without it. All 26 original documents survived. First-click p95 fell from 33.5 to 25.7 ms, but correct-pixel p95 rose from 32.8 to 37.3 ms. | Keep the smaller scroll buffer off. All 96 scroll samples matched, but the early memory saving disappeared. |
| [Prepared Terminal and blank guests](qa/terminal-spares-2026-12-14.md) | Removing the prepared page saved 157 MiB but raised median time to the first character from 145 ms to 2,834 ms. The revised moderate-pressure experiment keeps a ready Terminal for one use and a guest in each partition. Across six 26-tab pairs it saved a median 44 MiB of renderer and graphics commit. | Keep trimming opt-in. Combined commit increased in two pairs. The next open during sustained pressure can still be cold. All 12 first opens accepted input and the revised split test avoided all eight native fallbacks. |
| [Process reuse with smaller heaps](qa/renderer-pressure-2026-12-14.md#process-limit-with-a-smaller-javascript-heap) | One matched 26-tab pair saved 32.71% of renderer and graphics commit on revisiting all tabs and 32.21% after settling. First-click p95 rose from 27.6 to 36.2 ms and correct-pixel p95 rose from 39.6 to 60.4 ms. | Keep this combination off. The remaining gap was 280 MiB after settling and 314 MiB after revisits. |
| [Command, skill and agency caches](qa/renderer-catalogs-2026-12-14.md) | The three catalogs share one cleanup timer. After expiry the generated three-response test retained 100 KiB less JavaScript heap. At the full 65-response limit the difference was 2.34 MiB. | Enabled in source. Account for copies still in use by mounted components before estimating desktop savings. |
| [PDF assistant startup](qa/renderer-catalogs-2026-12-14.md#pdf-assistant) | Waiting to mount the editor saved 1.69 MiB of heap but increased direct press-to-focus p95 from 10.4 to 64.7 ms. Holding eight speculative requests saved 49 KiB and changed p95 from 9.5 to 10.1 ms. | Keep both experiments off. Check real palette and Settings readiness before changing their warmup. |
| [Five open and close cycles](qa/tab-cycles-2026-12-14.md) | All 125 closed documents were released. With 26 tabs open, renderer and GPU commit changed by +2.16 MiB between the second and fifth pass. After closure it rose 26.20 MiB and the renderer count returned to 11 each time. | Longer observation is needed. After closing, CPU rose by 3.84 seconds per minute and handles rose by 27 across the measured passes. Closing documents does not qualify as a 26-tab saving. |
| [Chromium process limits and memory policy](qa/renderer-pressure-2026-12-14.md) | With all 26 original documents still live, the device policy alone saved 12.58% after settling and passed the 60 Hz Liquid Glass tests. Using that policy with limits of 12 and 6 or per-site sharing saved 26.65%, 35.62% and 36.91% respectively against the first process reuse control. | Keep these options off. First-click p95 of 26.1 ms rose to 28.9, 54.2 and 160.8 ms respectively. None met the 40% goal after revisits. A single renderer hosted up to 22 app pages and helpers. |
| [Navigation session checks](qa/notification-polls-2026-12-14.md#sharing-one-session-lookup-on-navigation) | Recall and the desktop relay share a simultaneous session request. In a browser test 50 path changes made 50 reads instead of 100. Late account responses were ignored. | Enabled in source. Verify the effect on desktop navigation in the next build. |
| [Sharing protected Gardens](qa/garden-binding-2026-12-14.md) | Across 26 destinations, sharing seven protected Garden views cut settled renderer and GPU commit by 629 MiB (17.4%). First-click p95 rose from 38.3 to 87.0 ms and first correct pixel p95 from 50.8 to 122.9 ms. | Keep sharing off. This prototype had 20 shell tabs, verified all seven views stayed mounted and missed both thresholds. |
| [Inbox polling](qa/notification-polls-2026-12-14.md) | Reusing two prepared SQLite queries per connection cut CPU by 56–60% in the isolated inbox benchmark. Repeated reads kept current account, baseline and dismissal behavior. | Enabled in source. Whole-app savings remain unmeasured. The [updated theme test](qa/inbox-view-reads-2026-12-15.md) passes in both light and dark modes with the existing stylesheet. |
| [Complete Garden workspaces](qa/garden-workspaces-2026-12-14.md) | With eight empty test Gardens, one pane saved 41.4% of settled renderer and GPU commit. First-click p95 rose from 36.8 to 115 ms. Keeping two recent Gardens saved 34.3% with a 36.2 ms p95. | Keep these experiments off. Replacing a Garden in the two-pane trial took 160–168 ms during the switching series. The 26-tab target remains open. |
| [Same-site process sharing](qa/renderer-sharing-2026-12-14.md) | With all 26 tabs loaded, the renderer count dropped from 36 to 7. A minute after switching, renderer commit fell 47.7%, GPU commit rose 228 MiB and the combined reduction was 26.7%. | Keep the trial off. First-click p95 rose from 25.4 to 70.5 ms. Even at 40% savings, the limit for this pair would have been 50.8 ms. A single renderer hosted 22 app pages and helpers. |
| [File operations](qa/attachment-memory-2026-12-14.md) | Stream stored files, limit text preview reads to 2 MiB and remove an extra JavaScript copy during PDF uploads, downloads and printing. A 16 MiB upload to a verifying local receiver took 29 ms versus 130 ms at the median. | Enabled in source. The measurements cover temporary file allocations. Their effect on whole-app commit remains unmeasured. |
| [Renderer heaps](qa/renderer-heap-2026-12-14.md) | A smaller JavaScript heap saved 106 MiB of renderer and graphics commit a minute after switching in the untraced test. First-click p95 rose from 24.9 to 32.4 ms and correct-pixel p95 rose from 37.3 to 44.9 ms. | Keep the heap flag confined to QA. Reading CPU rose in both pairs. |
| [GPU resource lifetime](qa/gpu-resources-2026-12-14.md) | Detailed Chromium dumps found 373 MiB of page tiles in 393 MiB of shared images a minute after switching. The two Terminal renderers accounted for about 90 MiB of images. | Keep Chromium's extra resource release option off. Combined commit fell 9 MiB with tracing and rose 17 MiB without it. |
| [Rebuilt 26-tab comparison](qa/rebuilt-residency-2026-12-14.md) | At 30 minutes, total commit fell 2.3%, renderer and GPU commit fell 0.9% and private RAM fell 1.8%. CPU fell 17.8% over the last 15 minutes. | The defaults reloaded two extra sites. After 50 more switches renderer and GPU commit was 5.2% higher and click p95 rose from 34.9 to 37.2 ms. Keep unloading unchanged. The 40% target remains open. |
| [Quiet and minimized 26-tab comparison](qa/quiet-residency-2026-12-14.md) | CPU fell 5.9% while reading, 18.0% across the idle threshold and 25.1% while minimized. After idle, private RAM fell 4.5% and tree commit fell 0.6%. Renderer and GPU commit rose 1 MiB. | Keep current unloading rules. Repeated first-click p95 rose from 24 to 30 ms. Minimized tree commit rose 4.3%. This client predates the 14 December dashboard work. |
| [Renderer memory](qa/renderer-memory-2026-12-14.md) | Detached thumbnail strings from large file bodies, loaded preview validators only on demand and shared browser history. In isolated browser tests, eight 2 MiB files retained under 0.05 MiB for their thumbnails. The empty validator test saved 7.25 MiB. Twelve history panes dropped from 13.35 to 4.78 MiB before opening. | Keep list preparation for instant access. The covered-view experiment stays off. The five-Garden pressure run could not establish comparable memory savings. Rebuild and compare the entire app before assigning a percentage to these changes. |
| [Standalone 26-tab comparison](qa/standalone-residency-2026-12-14.md) | The completed 30-minute pair used 26–29% less CPU time while reading. Renderer and GPU commit was 3.8% higher at minute 30 and 2.3% higher after revisits. All 50 repeated clicks passed per arm. | One defaults attempt timed out on its first return. Plan, Settings and the slowest site return took longer in the retry. Preserve the current idle policy. The 40% target remains open. |
| [Windows and desktop](qa/desktop-tab-resources-2026-12-13.md) | Per-role sampling and matched 6- and 26-tab switching, CAD timer and minimize tests | Keep scheduling unchanged. Suppressing duplicate messages lowered CPU but the first-click p95 rose in both 26-tab series. Demand-driven CAD checks did not reliably lower CPU. |
| [Tab returns after 30 minutes](qa/renderer-commit-2026-12-14.md#returning-after-30-minutes) | Both real-time runs with small local pages completed 26 returns and 50 more switches. Nine protected tabs stayed loaded in each. | Keep the three recent background tabs and current idle delay. Reloaded pages took 77 ms to a scripted click versus 17 ms for loaded pages. Commit returned to its opening level after revisits. |
| [Standalone Garden interaction](qa/renderer-commit-2026-12-14.md#returning-after-a-natural-unload) | After 11 minutes one naturally unloaded Garden needed 860 ms for the first successful composer click. The four resident Gardens took 42–83 ms. The 93.5 MiB drop across the last idle interval disappeared on return. | Keep the three recent background tabs and current idle delay. The workspace trials still leave slow returns to older Gardens. |
| [Garden reader and sidebar](qa/garden-reuse-2026-12-14.md) | Enabled an indexed query with identical results and lower p95 in eight fixtures. Reusing one viewer for eight text files cut renderer and GPU commit by 24.5%. [Retaining validated text views](qa/garden-reuse-2026-12-14.md#keeping-validated-text-views-ready) saved 47–55% after 50 switches in one pane. | Keep file reuse, chat previews and more frequent unloading off. Even the faster retained variant increased repeated click p95 from 25 to 46 ms. |
| [Runtime and helpers](qa/runtime-cpu-2026-12-13.md) | Enabled the lower-cost Windows commit check and batched SQLite status reads. All 236 checks passed with the defaults and again with both disabled. | Leave BLAS thread counts unchanged. One thread slowed long requests. Two threads saved 450 MiB of commit but startup was slower in 7 of 10 pairs. Keep model expiry opt-in pending cold start measurements. |
| [Dashboard](qa/dashboard-resources-2026-12-13.md#matched-handoffs-and-reads) | Enabled overlapping reads for selected owner chats and removal of expired cache entries. Fixed cleanup of superseded PDF workers and signed-out voice polling. | Keep tighter cache budgets, extra timer suppression and deferred PDF work off. Each had a slower return measurement. |
| [Liquid Glass](qa/glass-2026-12-13.md) | Pause hidden scans and redraws. [Omit depth buffers on flat surfaces](qa/graphics-depth-2026-12-14.md). Both themes held 59.89 FPS at 60 Hz and visual return checks passed. | Median renderer and GPU commit fell 10–12 MiB in a single Terminal. Identical settings also showed large variation. High-refresh displays and physical input need separate verification. |
| [Recall](qa/recall-2026-12-13.md) | Enabled indexed local history reads and simultaneous same-owner health request sharing. All 82 checks passed in both modes. | Recording, synchronization and the separate Screenpipe process are unchanged. |

The linked reports include the switches, rollback steps and comparisons. The shorter idle window, a smaller warm set, deep freezing and a shared internal renderer remain conditional on the earlier release gates. The isolated Windows runs do not qualify as packaged parity, a live service burn-in or a workday pilot.

| Delivery | Primary work | Decision before proceeding |
| --- | --- | --- |
| 1. Baseline and background work | Measure the same 26-tab session, consolidate duplicate requests and profile the supervisors | Can we cut CPU while the user sees the exact same frames? |
| 2. Hidden pages and memory | Stop hidden draws and release unused buffers, caches and helpers | Does memory stay lower after returning to every tab? |
| 3. Fast return | Restore state first, then test sleeping and targeted unloading separately | Does the next interaction work immediately, even after a long absence? |
| 4. Architectural pilot | Try a shared view for a small set of internal pages only if needed | Is the additional saving large enough to justify the extra recovery and isolation work? |

## 1. What success means

Compare each change with the current unified desktop on the same machine, build mode, display, power profile, tab history and enabled features. These are proposed engineering targets. The exploratory samples below do not establish achievable savings.

| Outcome | Initial target for the completed work | How to judge it |
| --- | --- | --- |
| Less CPU while reading | At least 30% lower mean process-tree CPU in the settled 26-tab reading workload | Keep the same page, moving wallpaper and services visible and active. Compare CPU seconds per minute. |
| Less CPU when minimized | At least 50% lower in the matched quiet workload | Run a second pass with audio, Recall and an agent active. Require uninterrupted work. |
| Less memory | At least 20% lower steady private commit and 15% lower private working set in the 26-tab workload after the same navigation history | Measure the entire process tree at minutes 15 and 30. Report peak commit, GPU memory and reload counts as well. |
| Renderer and graphics target, 15 December | Aim for roughly 30% lower **combined private commit** in the real app | Measure the same 26 tabs at minutes 15 and 30, then after revisiting every tab. Count each PID once. Require the same protected documents, functional features and verified first input within the agreed limit. |
| Foreground quality | Preserve image quality, input response and time to useful content, subject to the first-click tradeoff and up to 5% slower Liquid Glass motion. | Assess each foreground scenario separately. A gain in another scenario cannot offset a regression. |
| Long sessions | No increasing floor in private bytes, renderer count, GPU resources or handles across repeated identical open, use and close cycles | Compare the settled end of each cycle after warmup. Investigate sustained growth before expanding rollout. |

CPU reductions are relative. A change from 10% to 7% of the machine is a 30% reduction. If baseline use is near the measurement floor, report the absolute difference and avoid percentage claims. Keep services, camera and recording preferences, refresh rate, graphics settings and accessibility preferences identical in each pair.

The renderer and graphics target uses Windows private bytes, summed over the union of Electron's renderer and GPU processes. The target is 0.60 times the matched control at each checkpoint. Report dedicated and shared GPU memory separately. Adding those counters to the private-byte total risks double counting. Keep Task Manager's private working set as a separate outcome. A drop immediately after launch or after closing pages does not qualify as a saving for an unchanged workload.

### Current evidence

[Two real 26-tab closure experiments](qa/renderer-commit-2026-12-14.md) measured 3,794–3,806 MiB of renderer and graphics commit after 90 seconds. Explicitly closing eight Gardens and four PDFs freed 1,573–1,622 MiB. The same 40% cut with all tabs still usable would leave only 55–99 MiB for their replacement state if everything else stayed equal. Test reuse of compatible internal views before considering earlier unloading. The two diagnostics used disposable accounts and do not establish a saving for open tabs.

[While many tabs were open](qa/desktop-tab-resources-2026-12-13.md#while-many-tabs-were-open), the running executable group alone used 6,694 MiB of private RAM. Of that, 5,076 MiB came from 27 renderers and 1,160 MiB from graphics. These observations preceded the new defaults. Lower CPU for service work and shorter-lived caches do not establish a comparable reduction in that working set.

[Live measurements after rebuilding](qa/desktop-tab-resources-2026-12-13.md#running-build-after-restart) cover two one-minute windows on the user's running desktop. The later one averaged 3,558 MiB of commit for `Breadboard.exe` and 7,284 MiB including descendants, with 4,409 MiB of private RAM and 3.64% machine CPU. Both windows had 17 renderers. The older 26-renderer sample below used a different workload, so these numbers cannot establish a performance improvement.

[Raw samples and fixture timings](qa/desktop-resources-2026-12-13.json) come from one development session and separate isolated tests. Two short full-tree samples measured **10.8–11.0 GiB committed, 6.1–6.3 GiB in private RAM and 8.75–14.07% CPU** across 16 logical processors. Activity changed between samples. These figures do not establish idle use, a leak or a packaged-build baseline.

| Component | Private commit | Private RAM | Machine CPU | First investigation |
| --- | ---: | ---: | ---: | --- |
| 26 Chromium renderers | 4,352–4,472 MiB | 3,400–3,446 MiB | 3.80–3.83% | Attribute each renderer to a tab, document, helper or spare before deciding what can sleep. |
| Graphics process | 1,485–1,603 MiB | 1,126–1,139 MiB | 1.54–2.05% | Trace hidden frame production, retained surfaces and texture lifetime. |
| Recall / Screenpipe | 2,181–2,186 MiB | 177–182 MiB | 0.38–1.00% | Identify the source of the large commitment before estimating reclaimable RAM. |
| Dashboard | 954–963 MiB | 608–774 MiB | 0.38–2.97% | Correlate requests, allocation bursts, server work and cache retention. |
| ChatMock | 697–698 MiB | 207 MiB | 0.04–0.89% | Separate import costs and retained service state from request spikes. |
| 8–9 runtime supervisors | 7–8 MiB | 4 MiB | 1.17–1.52% | Profile repeated Windows calls while preserving the memory guard. |

Rows cover selected components. The GPU process figures refer to CPU time and Windows memory. Measure dedicated and shared GPU memory separately. The saved session had 26 tabs, including nine explicitly marked **Never offload tab**. Equal tab and renderer counts do not establish a one-to-one mapping.

For scale, applying the proposed targets to the first sample would mean reclaiming about 2.17 GiB of commit and 0.94 GiB of private RAM. All nine supervisors together held about 8 MiB of commit. Focus memory work on documents, graphics and service allocations. Treat supervisor work as a CPU opportunity. Track the net savings after reopening tabs, including the cost of any new cache.

### What the return-time experiment tells us

Eight trials per condition measured the first matching content pixel in an isolated Electron 43.8.10 shell. A scripted button check followed. Each series had its own loaded control.

| Series | Condition | Median to content | Observed range |
| --- | --- | ---: | ---: |
| Restore | Loaded and attached | 20.5 ms | 13–31 ms |
| Restore | Graphics surface detached, document retained | 26.5 ms | 11–32 ms |
| Restore | Unloaded, trivial local response | 44 ms | 39–67 ms |
| Restore | Unloaded, 250 ms simulated server wait | 309 ms | 294–312 ms |
| Restore | Same wait with a correct 150 ms head start | 139 ms | 132–141 ms |
| Freeze | Loaded control | 24.5 ms | 15–31 ms |
| Freeze | Detached, frozen and reactivated | 23 ms | 11–32 ms |

A small page can return quickly if it avoids another request. A correct prediction moved work before the click. It still consumed resources. No trial measured real network latency, a large document, a physical click, or the cost of wrong predictions. In three longer checks a pending timer ran 3–4 ms after reactivation, but the expected document `resume` event was missing. Chromium also reported widget IPC warnings. Treat freezing as experimental.

## 2. Protect what the user sees

### Liquid Glass is a release gate

The [Terminal glass](../dashboard/src/app/new-tab/terminal-glass.tsx) refracts the [wallpaper canvas](../dashboard/src/app/components/ambient-canvas.tsx). The [glass engine](../dashboard/src/vendor/liquid-glass/engine.ts) schedules motion and pointer reactions on animation frames. The [ambient governor](../dashboard/src/lib/ambient-frame-governor.ts) already schedules certain decorations at 15 FPS and lights and Terminal ink at 30 FPS. Those schedules apply to their own effects. **Never apply a 15 or 30 FPS cap to interactive glass.** Preserve the existing animation clocks, display cadence and reduced-motion behavior.

- Keep resolution, pixel ratio, refraction, blur, tint, sampling, antialiasing, transitions and hardware acceleration unchanged. No flattened replacement, forced software rendering, global FPS cap or quality reduction under load.
- Exercise pointer sweeps, clicks and drags across the lens, expanding search suggestions, dock popovers, changing Gardens, scrolling, live palette and Spotify transitions, resize, theme switch and returning from a background tab. Include the separate [assistant bar capture path](../dashboard/src/app/components/hermes/liquid-glass-scene.ts).
- Run a fixed motion sequence on a 60 Hz display and at the machine's native high refresh rate where available. Record scale, actual refresh, adapter, power mode and any variable refresh. Test light and dark themes. Report unavailable configurations as untested.
- Record delivered frames with compositor presentation timestamps or an OS presentation trace. Match them to glass draw, input and wallpaper frame markers. Count distinct updates during continuous motion. A window that presents repeated pixels can look busy in a counter while the lens stutters. Keep continuous pixel capture out of timing runs.
- Compare median delivered FPS, p95 and p99 frame intervals, missed refreshes, longest pause, and p95 input-to-visible response during each interaction. At 60 Hz a refresh takes 16.7 ms, at 120 Hz 8.3 ms and at 144 Hz 6.9 ms. Use each effect's intended cadence and the paired baseline. Exclude deliberately static intervals from moving FPS.
- Run a separate visual pass. Preserve the wallpaper and lens on the same frame, one shared wallpaper upload per draw, the correct palette on first reveal and no new forced layout on a wallpaper-only update. Fail on any reproducible flash, stale lens, jump, flat fallback, smeared frame or mismatch. Extend the [glass motion test](../dashboard/tests/terminal-glass-motion-ui.test.mjs) and [dock test](../dashboard/tests/browser-dock-glass-ui.test.mjs).

**Release rule updated on 13 December.** Run unchanged baseline against itself first to measure noise. Alternate baseline and candidate in at least five matched pairs per critical scenario. The user allows up to 5% degradation in Liquid Glass motion. Flag a median delivered FPS loss over 5%, a p95, p99 or peak frame interval increase over 5%, an increase over 0.5 percentage points in missed refreshes, or one extra refresh of p95 input delay. Keep checking for repeatable input regressions and visible artifacts. If noise masks the effect, repeat longer runs and keep the change off until resolved. This allowance does not extend to tab selection, first input, restore latency, missed clicks or visual quality.

### Switching and interactivity

Start the clock at physical input. Record the strip change, first correct live pixels, first successful input in the destination and restored position separately. Keep the current green progress bar and normal controls. A screenshot or yesterday's data cannot satisfy the usable-content check.

| Scenario | Proposed target | Required behavior |
| --- | --- | --- |
| Resident or sleeping tab | Compare first-click p95 using the 14 December tradeoff. Report p50 and work toward physical p95 under 100 ms. | Same-frame tab marker and content as often as baseline, no wrong pixels, no lost first click or key |
| Reopened cached Garden, chat or Settings | Physical p95 under 200 ms, cached Settings under 100 ms | Correct account, selected section, draft, focus and scroll anchor before interaction |
| Prepared new Terminal | Physical p95 under 150 ms | Search accepts the first keystroke and glass is current on reveal |
| Representative local PDF up to 10 MB | Physical p95 under 1 s to requested page | Preserve zoom, page, selection where supported and annotations. Measure large and scanned PDFs separately. |
| External website | Preserve loaded return times and compare cold reloads by site and network profile | Avoid increasing the rate of visible reloads. Preserve media, forms, history and permissions. |

These targets build on the [existing performance plan](PERFORMANCE_IMPLEMENTATION_PLAN.md). The 10 December physical benchmark in `docs/qa/tab-switching-unified-2026-12-10/` recorded unified visible p95 of 102.7, 102.1 and 133.7 ms at 5, 15 and 30 tabs. A 100 ms target is aspirational where the baseline misses it. The hidden fixture and physical measurements have different starting points. The [residency comparison](../qa/electron/summarize-residency.mjs) reports the first-click limit alongside the memory checkpoints. A short drill alone cannot qualify a change.

## 3. Implementation order

Each numbered change should be independently measurable and reversible. Start steps 1–3 after the baseline. Step 4 must pass before any change in step 6 that increases document unloading. Step 5 can proceed separately. Only pursue step 7 if the remaining memory is worth the architectural cost.

### 0 · Establish a repeatable baseline

- [x] Extend the [interaction traces](../dashboard/src/lib/performance/interaction-trace.ts), [tab activity fixture](../desktop/tests/fixtures/tab-switch-activity.cjs) and [Windows sampler](../qa/memory/windows-sampler.ps1). Use a test-only mapping from window, tab and document generation to WebContents, OS PID and role. Record guest, native fallback, shared shell, spare and prepared Terminal separately. Count a PID only once. Track service descendants even when installed outside the project.
- [ ] Sample CPU deltas, private bytes, private working set, free system commit, GPU memory, handles, live documents, cache bytes, request rate and timers while hidden. Record service wakeups, renderer long tasks and IPC volume. Reconcile totals with Windows. Keep detailed profiling out of normal builds and measure its own overhead.
- [ ] Use isolated profiles with representative test data. Save revision, working-tree changes, Electron version, mode, hardware, feature settings and scripted actions. Compare development and packaged runs separately. Log opaque IDs, counts and durations only. Exclude content, URLs, credentials and screen images from performance logs.
- [ ] Repeat 5, 15, 26 and 30-tab runs. At 26 tabs recreate nine Garden pages, four document/workspace pages, two Terminal pages, Plan, Settings and nine websites, including nine explicit keep-loaded choices. Exercise all pages in a fixed order. Track restored-but-unvisited tabs separately. Repeat with default keep-loaded settings as a separate experiment.
- [ ] After a five-minute warmup, sample quiet reading, minimized and active interaction for five minutes each in separate repeatable runs. Also run a fresh 30-minute session across the offload boundary. Collect at least 50 switches per condition, report cold starts separately and retain cancellations, timeouts and failed restores. Include rapid A–B–A switching, keyboard shortcuts, splits, multiple windows, streaming chat and a document job.

**Exit evidence** — A baseline report with per-role totals and foreground traces, a list of existing failures and a repeatability check. Attribute the largest avoidable costs before choosing the first patch.

### 1 · Reduce service CPU without changing behavior

- [x] Profile the [native supervisor](../native/runtime-supervisor/src/main.rs) around `job_memory`, `system_commit`, the wait loop and telemetry. A guarded tree checks every 25 ms and emits memory telemetry at a slower 250 ms cadence. With nine guarded supervisors that allows roughly 360 checks per second. Measure kernel time and call counts before attributing the cost.
- [ ] Preserve the 25 ms guarded check, current Job Object limits, admission reserves, pre-resume checks, termination behavior and shutdown responsiveness. First remove duplicate reads in one iteration and avoid formatting or sending unchanged nonessential diagnostics. If process enumeration dominates, trial reusing validated process handles with process identity, job membership, exit and new-child checks. Reject stale or incomplete accounting and fall back to the existing path.
- [ ] Compare old and candidate values under rapid child churn, process exit, PID reuse, allocation spikes and concurrent service startup. [Repeated allocations in two children and a grandchild](qa/runtime-cpu-2026-12-13.md#repeated-child-allocations-on-14-december) passed with both policies. Verify PID reuse, injected pressure, handle stability and concurrent service startup separately. Reject slower enforcement, missed descendants, handle growth, false shutdowns or slower cancellation. Do not trade safety margins for CPU.
- [ ] Trace repeated dashboard polls across tabs. Start with Hermes activity, notifications, speech and profile reads. Deduplicate identical in-flight reads per account and permission scope. Where several tabs need the same data, share a server-side result or one subscription and send changes to listeners. Keep streaming turns, notifications, cancellation and reminders live. Resume with one refresh and back off failed retries.

**Exit evidence** — Lower supervisor or dashboard CPU in the same workload, unchanged guard behavior and no additional delay for new messages, stop requests or notifications. A 40% cut in supervisor CPU is a useful first experiment goal.

### 2 · Stop drawing hidden work

- [ ] Audit [shell throttling](../desktop/src/main/window-shell.ts), [window options](../desktop/src/main/window-options.ts), [visibility reporting](../desktop/src/main/unified-surfaces.ts) and [first-paint exceptions](../desktop/src/main/first-paint.ts). In [Electron 43.8.10](https://github.com/electron/electron/blob/v43.8.10/shell/browser/native_window.cc#L675-L688), one unthrottled source can keep the window compositor unthrottled. Verify the actual frame stream before attributing CPU to this setting.
- [ ] Keep all visible panes, split partners, popouts, overlays, picture-in-picture and the incoming page during reveal responsive. Trial normal throttling only when an entire window is hidden or minimized and no capture or presentation needs it. Restore the prior setting before showing the window. Release temporary exceptions on success, error, timeout, cancellation and close. Avoid changing the Windows occlusion workaround globally.
- [ ] For an inactive guest inside a visible window, verify its reported visibility, animation callbacks and poll counts. Use existing presentation signals to suspend hidden-only canvas draws, layout scans, duplicated status reads and capture of the assistant bar. On return, seek to the current palette and animation phase, draw one current frame and resume the normal clock. Never replay a queue of missed frames.
- [ ] Trace GPU resource lifetime across switching, resizing and closing. The [128 MiB cache](../desktop/src/main/tab-surface-cache.ts) budgets additional surfaces only. Trim eligible surfaces after the replacement has painted. Measure actual memory released and preserve the outgoing view until the handoff is safe. Check for detached canvases, textures and stale capture buffers before changing cache size.

**Exit evidence** — Verified hidden pages stop unnecessary draws. The active page still passes the glass, focus, split, fullscreen and switch tests, including after 100 minimize and restore cycles.

### 3 · Reduce retained memory outside tabs

| Owner | Experiment | Accept only if |
| --- | --- | --- |
| [Dashboard](../dashboard/scripts/runtime-v2-dashboard-diagnostics.mjs) | Compare V8 heap, external buffers, cache entries, pending requests and retained listeners before and after repeated visits. Bound the largest measured caches by bytes and lifetime. Cancel superseded work. | No extra cold compiles, stale results, slower first response or extra disk churn. |
| [Recall](../dashboard/src/lib/recall/runtime-service.ts) | Separate capture, encoding and indexing costs with matched fixture recordings. Inspect committed allocations and reusable buffers. Compare idle and recording states independently. | Recording stays enabled when requested, quality and timestamps remain intact, audio stays in sync and indexing keeps up. |
| ChatMock, Hermes, Spotify and other helpers | Measure startup imports, resident caches, subprocess ownership and overlapping sessions. Tear down genuinely orphaned work. Consider delayed initialization only for expensive optional components with measured fast startup. | Agent first token, playback, reconnect, gateway delivery and background jobs meet baseline. No duplicate engines. |

Never count disabling a feature, trimming a working set by force, moving work into another process or increasing the page file as a saving. Measure the complete tree again after each change.

### 4 · Make restoration fast before unloading more

- [x] Extend the [tab manager](../desktop/src/main/tab-manager.ts) and [session model](../desktop/src/main/tab-session.ts) with a small, versioned record per eligible internal tab. Capture route, selected panel, scroll anchor and offset, PDF page and zoom, thread ID, focus target and data revision. Reuse existing draft and annotation stores. If a save is pending or cannot be verified, keep the page loaded.
- [ ] Restore visible content first. Read only the required chat rows around the anchor, render the requested PDF page before thumbnails or outline, and restore cached Garden data before revalidating. Preserve the existing [chat virtualizer](../dashboard/src/app/components/chat/virtualized-message-list.tsx). Never show cached content before confirming account and access. Clear invalid records on logout, permission change, revision mismatch or close. Private state stays in memory and expires with its private session.
- [ ] Keep the existing immediate strip switch and outgoing-page handoff. Tag every asynchronous restore with tab identity and navigation generation. Cancel superseded restores and ignore late completions. A failure leaves working controls and an inline retry. Never let a click or keystroke reach the outgoing page.
- [ ] Test one speculative preparation at a time after a deliberate hover or keyboard focus. Begin with a 100 ms dwell and only local, read-only work for eligible internal pages. Reuse a spare and cancel on pointer exit, changed selection, pressure or foreground work. Never trigger external navigation, mark-as-read, recording, agents or permission prompts. Selection starts immediately with or without a prediction.
- [ ] Compare against a no-prediction run. Count hits, wasted CPU, bytes fetched, extra live documents and false positives when the pointer crosses the strip. Remove speculation if savings disappear under realistic misses. Prefer state restoration to screenshots. If a preview is later needed, scope it to a safe internal page, keep it in memory with a byte limit, prevent interaction and discard stale previews.

**Exit evidence** — A forced offload and real return pass the latency and state checks for each eligible page class. Keep classes that miss the target on their existing policy. A preview never qualifies as interactive.

### 5 · Trial sleeping tabs

Use [Firefox's separation of layer warming and document lifetime](https://github.com/mozilla-firefox/firefox/blob/main/browser/components/tabbrowser/AsyncTabSwitcher.sys.mjs#L879-L928) and [Chromium's freeze eligibility checks](https://github.com/chromium/chromium/blob/main/components/performance_manager/freezing/freezing_policy.cc) as references. Freezing pauses work and retains the document. Measure any memory reduction separately.

| State | Entry rule for the first trial | Return path |
| --- | --- | --- |
| Visible | Selected, split, in a visible popout or needed during transition | Full rendering and input priority |
| Recently used | Just left the foreground | Keep the current three recent tabs warm under normal conditions. Remove avoidable hidden work immediately. |
| Sleeping | Eligible, outside the warm set and hidden for 30 seconds in the experiment | Restore active execution before showing the page. Verify a fresh frame, timer, IPC and successful input. No document reload. |
| Unloaded | Eligible under the existing idle or pressure policy, with safe restoration | Restore from the saved state. Do not revive other tabs. |

- [ ] Model visibility, ability to sleep and ability to unload separately. Recheck eligibility immediately before a transition and again after any asynchronous save. Protect explicit **Never offload tab** choices, Terminal defaults, drafts and unsaved form input, uploads, downloads dependent on the page, live media, calls, capture, active agents, automation, developer tools, authentication, loading, recovery and pending saves. When uncertain, keep the page active enough for its work.
- [ ] Start with cooperative pausing on owned pages. Make deep freezing a separate, default-off experiment. Resolve the missing resume notification and widget warnings before rollout. Test background locks, storage, reconnects, timers, messages, input, lost GPU contexts, OS sleep and renderer crashes. Never attach a production debugger as a blanket freezing mechanism.
- [x] On failed wake, stop new freezes and return remaining sleepers to normal execution. Preserve state and use the existing safe recovery path. Never silently reload a page with unconfirmed edits. Record failures and exclude the affected page class.

### 6 · Reclaim memory based on need

- [x] Keep the existing normal ten-minute idle delay and pressure thresholds initially. Respect the separate [surface governor](../desktop/src/main/tab-memory-pressure.ts) and Windows commit policy. Extend existing decisions rather than introducing a second controller. Record which candidates would have been unloaded in a decision-only trial.
- [x] [Measure both blank app views, the browser guest and the separately prepared Terminal](qa/terminal-spares-2026-12-14.md). Compare the smaller pool while [minimized](qa/desktop-tab-resources-2026-12-13.md), check replenishment and reject changes that regress input or cause native fallbacks.
- [ ] Before enabling trimming, verify repeated new tabs under sustained pressure and after restoring the window. Keep foreground interactions, splits, recovery and the physical first input within the release limits.
- [x] If pressure persists, rank eligible background pages by expected private bytes actually released, time since use, frequency of return and measured restore cost. Account for shared processes. Prefer large, rarely used, inexpensive-to-restore pages. Keep recently reopened tabs protected from repetitive unloading. Preserve existing emergency handling and service reserves.
- [ ] Start with one ordinary eviction at a time. Remeasure headroom before continuing. Use recovery hysteresis to prevent repeated unload and reload cycles. Track reopens within 30 seconds and five minutes, user-visible waits per hour and cumulative time waiting. Reject a policy that improves memory by moving delay into frequent returns.
- [ ] Only after steps 4–5 pass, trial a smaller warm set or shorter normal delay for proven page classes, one variable at a time. Keep the current settings if the additional savings are marginal or any user-visible metric exceeds its agreed limit.

### 7 · Optional structural change for internal pages

If loaded internal pages still dominate, prototype one reusable view per visible pane for one low-risk, read-only Garden flow. [VS Code reuses editor panes](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/parts/editor/editorPanes.ts#L295-L370) and [saves per-editor view state](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/parts/editor/editorWithViewState.ts#L145-L173). Breadboard's unified shell already synchronizes composition, but loaded guest documents can retain separate JavaScript heaps.

Measure incremental private bytes per additional tab, simultaneous split behavior, navigation, focus, back/forward history, account isolation and the impact of one renderer crash. Keep external sites, private contexts, authentication, agent-controlled browsing and incompatible documents isolated. Expand only if the pilot materially lowers memory beyond steps 1–6 within the agreed latency limits and without added recovery risk. Keep the existing guest path available.

## 4. Verification and rollout

### Runbook

Run from the repository root in an isolated test checkout with fixture accounts and a dedicated Windows desktop. Some tests open real windows. See the [tab fixture runbook](qa/desktop-tab-resources-2026-12-13.md#reproduction) and [compositor runbook](qa/glass-2026-12-13.md#reproduction) for the new measurements.

```powershell
npm.cmd --prefix desktop run build
npm.cmd --prefix desktop run test:build
node --test --test-concurrency=1 desktop/dist-tests/tests/tab-surface-cache.test.js desktop/dist-tests/tests/tab-manager.test.js desktop/dist-tests/tests/tab-frame-readiness.test.js
node --test dashboard/tests/ambient-frame-governor.test.mjs dashboard/tests/terminal-glass-motion-ui.test.mjs dashboard/tests/browser-dock-glass-ui.test.mjs
cargo test --manifest-path native/Cargo.toml -p breadboard-runtime-supervisor
npm.cmd run qa:memory:smoke
```

On an unobstructed Windows test desktop, run the physical benchmark separately for baseline and candidate builds with distinct output folders. It moves the real pointer. Its `--evicted` option exercises surface eviction. Use separate `--unloaded` and `--sleeping` runs for document release and cooperative pausing.

```powershell
node desktop/scripts/benchmark-tab-switching.mjs .tmp/physical-baseline --modes=unified
node desktop/scripts/benchmark-tab-switching.mjs .tmp/physical-baseline-detached --modes=unified --evicted
```

Before enabling a change by default, run the relevant Electron integration tests, the critical desktop flow and packaged parity checks. Run the existing six-hour Runtime V2 burn-in with its required prerequisites where applicable and a separate repeated tab workload with growth tracking. Follow [memory tuning](MEMORY_TUNING.md) and [runtime containment](MEMORY_ARCHITECTURE.md). A skipped GPU test, sampler-only run, aborted memory test or missing packaged comparison is an evidence gap. Record existing failures on the unchanged revision, then reproduce and resolve any new ones.

### Promotion and rollback

1. **Measure with behavior unchanged.** Save a matched report under `docs/qa/` for each step. Include configuration, sample counts, median and tail latency, errors, memory peaks, CPU time, frame traces, quality checks and allocation attribution. Report the cost of the measuring tools.
2. **Enable one experiment in a test profile.** Keep separate switches for service changes, hidden rendering, preparation, freezing, eviction and shared views. Verify that turning each off restores the previous behavior. Compare isolated changes first, then test them together.
3. **Run an opt-in pilot.** Include a normal workday with actual switching patterns and a second run under bounded memory pressure. Check battery and plugged-in operation. Keep experimental changes off for unverified page classes and configurations.
4. **Stop immediately** on lost work, cross-account content, broken media or notifications, repeated reloads, missed guard deadlines, input failures or reproducible frame or latency regressions beyond the agreed limits. Cancel preparation, restore previous scheduling, wake sleepers safely and revert the responsible policy. Avoid a mass reload. Preserve valid state and rerun the failing scenario against the original build.
5. **Promote only measured wins.** Require the same visual quality and responsiveness within the agreed first-click and Liquid Glass limits. If savings fall short, document the remaining cost and prioritize the next measured source. Do not lower graphics quality or silently disable services to meet a target.

**Development milestone.** The [26-tab measurements](qa/development-renderers-2026-12-15.md) reached the revised approximate 30% goal for renderer and graphics commit with the tabs loaded. The switch preserves the choice between memory savings and faster first clicks on the next launch.

**Release evidence.** A wider rollout still requires before-and-after measurements covering personal workloads and the whole process tree, a clean foreground comparison including Liquid Glass, verified state recovery, a successful soak and a tested rollback.
