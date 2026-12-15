# How much memory can faster tab return recover?

14 December 2026 · Windows · Electron 43.8.10 · 60 Hz at 125% · standalone development build

**Closing eight Garden workspaces and four PDF viewers released 1,573–1,622 MiB of renderer and graphics commit.** Those pages were explicitly closed in disposable profiles. Keeping the same 26 tabs usable with 40% less commit remains unproven.

## Where the memory went

The [test](../../qa/electron/specs/investigation/tab-residency.spec.ts) opened nine empty private Garden workspaces, four real attachment viewers with generated 64-page PDFs, two Terminals, Plan, Settings and nine simple loopback sites. It selected **Never offload tab** on seven background Gardens, one PDF and Settings using the native menu callback. The first Garden stayed visible. The test warmed for 60 seconds, measured an unchanged 30 seconds, then closed each group of synthetic tabs and waited another 30 seconds. We reversed the order of the first two groups in a fresh profile. Both runs completed with hardware compositing enabled. The prebuilt client includes the 13 December defaults and predates the 14 December offline PDF cleanup.

[Aggregate samples](tab-allocation-2026-12-14.json) sum Windows private bytes for the Electron renderers and GPU process, in MiB. Dedicated and shared GPU counters are separate. The first run checked sampled PID coverage. The second also checked process creation times before and after each sample. Both had 36 renderers and one GPU process before closing anything. The role list includes shell and spare renderers.

| Checkpoint | Gardens closed first | PDFs closed first |
| --- | ---: | ---: |
| All open, immediately | 5,117 | 5,174 |
| All open, 60 seconds | 3,788 | 3,803 |
| All open, 90 seconds | 3,794 | 3,806 |
| After first group | 2,794 | 3,144 |
| After both groups | 2,221 | 2,184 |
| Reduction after closing 12 tabs | 41.5% | 42.6% |
| 60% of the 90-second reading | 2,276 | 2,283 |

The opening peak fell by about 26% on its own. At 90 seconds the GPU process accounted for 1,174–1,183 MiB, about 31% of this combined figure. Renderer memory has to fall to reach the goal. The [surface cache](../../desktop/src/main/tab-surface-cache.ts) budgets 128 MiB of extra reservations. Its budget does not describe the GPU process's total allocations.

| Group closed | Change in renderer commit | Change in GPU process commit | Combined per page, group average |
| --- | ---: | ---: | ---: |
| Eight empty Garden workspaces | −791 to −812 MiB | −149 to −209 MiB | −120 to −125 MiB |
| Four PDF viewers | −473 to −480 MiB | −94 to −189 MiB | −143 to −165 MiB |

These are differences between settled samples. GPU pools serve multiple pages, so the per-page averages are only useful for planning. Roughly four fifths of the combined reduction came from the renderer processes. Moving a compute helper to another language would leave the separate browser documents, JavaScript heaps and graphics surfaces in place.

If all other allocations stayed equal, replacing those twelve documents could add only **55–99 MiB in total** over their closed state to reach 40%. This is an estimate based on closing a fixed set of pages, including eight protected ones. It does not justify unloading protected tabs. Even a very efficient shared Garden view alone would leave a large gap.

An independent lightweight shell residency run and changing system activity overlapped both diagnostics. Background Windows memory pressure increased during the second run. After the Terminal close the second run had an additional renderer disappear. Treat those later groups as observations only. Do not compare CPU, launch peaks or physical RAM as a policy win. The fixtures omit real account data, large chats and external websites. The test profiles disable optional integrations.

## Returning after 30 minutes

The [later standalone comparison with actual Garden, attachment and Terminal pages](standalone-residency-2026-12-14.md) measured 2,834 versus 2,940 MiB of renderer and graphics commit at 30 minutes. The earlier shell measurements below use simpler documents and report a different process group.

The [two 26-tab runs](desktop-residency-2026-12-14.json) used the real Electron shell and tab manager with [small local HTML stand-ins](../../desktop/tests/fixtures/tab-resource-workload.cjs). Both waited 30 minutes of wall time. Both used the same unload timing and disabled experimental policies, including deep sleep and speculative preparation. Nine protected documents stayed loaded in each run. Twelve documents needed a reload. All 26 destinations handled a scripted button click and the runner then completed 50 more switches in each build.

| Measurement | Earlier shell | Later shell |
| --- | ---: | ---: |
| Process tree commit at start, MiB | 1,591 | 1,586 |
| At 15 minutes, MiB | 922 | 916 |
| At 30 minutes, MiB | 906 | 917 |
| After visiting all tabs, MiB | 1,605 | 1,602 |
| 14 loaded returns, median / p95 to scripted click | 17 / 63 ms | 17 / 63 ms |
| 12 reloaded returns, median / p95 to scripted click | 77 / 139 ms | 77 / 94 ms |

The roughly 670 MiB saved while idle came back when the tabs were used. The median reload penalty was **60 ms** even for simple pages. The small groups put p95 at the single slowest observation. The script calls the destination button directly and does not check physical hit testing, hydration of a real Garden, or the first visible frame. The build comparison does not establish an improvement. The control experienced more memory pressure and other work overlapped both tests. At minute 30 the two private working sets were 162 and 624 MiB despite similar commit. A separate interrupted run is recorded only as an interruption.

Repeat with `node desktop/scripts/benchmark-tab-resources.mjs soak desktop/.tmp --tabs=26 --control=<compiled-dist>` for each compiled directory in turn, with `BREADBOARD_CAD_HINT_ON_DEMAND=0`. Keep the machine otherwise idle for CPU comparisons.

## Five actual Gardens after 11 minutes

The [standalone trial](garden-idle-2026-12-14.json) opened five empty Gardens under one disposable owner and left the first visible for 660 seconds. It used the normal protection settings. The five document identities survived. The runner correctly marked the trial **incomplete** at its required reload check. The following observations apply only to resident documents.

- Combined renderer and GPU commit went from 2,122 MiB at opening to 1,419 MiB at one minute and 1,431 MiB at eleven minutes. The initial reduction happened without unloading a single Garden.
- The four new Gardens took 1.26–1.99 seconds from open to an interactive composer in the DOM. These first opens include initialization. They cannot establish the delay on a return.
- All five first clicks focused the correct composer, at 48, 40, 44, 43 and 37 ms from selection. The median was 43 ms. The measurement includes the test driver's document check and delivery of a trusted event directly to the target WebContents.
- This run supplies no natural reload time, no physical-input result and no 50-switch result. The driver stopped before the subsequent switches. The existing warm-set size leaves one possible candidate in a five-tab session. Eligibility checks can still keep that tab loaded.

### Rapid selection and explicit reopening

The [next five-Garden run](garden-reopen-2026-12-14.json) completed with the same standalone build. It used the real composer and trusted input, delivered directly to each selected guest. The app ran in a disposable profile. No message was sent. These are elapsed times including test driver overhead. Compare the first two rows, which both verify the destination URL, document identity and composer availability before the click.

| Action | Trials | Median | Slowest |
| --- | ---: | ---: | ---: |
| Select a loaded Garden and click its composer | 5 | 35 ms | 41 ms |
| Reopen a closed Garden and click its composer | 5 | 521 ms | 540 ms |
| Alternate between two known live documents and click | 50 | 14.4 ms | 28.9 ms |
| Return to A after briefly selecting B, click and type | 10 | 39.7 ms | 70.6 ms |

On explicit reopen the shell acknowledged presentation in 248–294 ms. The composer was usable at 454–485 ms, and the trusted click succeeded at 506–540 ms. The 50 alternating switches had a first-click p95 of 20.9 ms. They reused the known document identity and omitted the extra DOM lookup. All ten characters survived the following 250 ms and were cleared with Backspace. B had already been acknowledged on all ten trials, so a delayed B response still needs a separate test. The standalone runner does not measure Windows hit testing.

The rapid run also exposed a measurement problem. Electron reported capture on the oldest inactive Garden despite a hidden document, no playback, no open developer tools and no detected pending form input. [Playwright enables focus emulation](https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/chromium/crPage.ts#L546-L555). [Chromium holds a capture handle for that emulation](https://github.com/chromium/chromium/blob/main/content/browser/devtools/protocol/emulation_handler.cc#L1034-L1050), and [Electron reports Chromium's capture status](https://github.com/electron/electron/blob/main/shell/browser/api/electron_api_web_contents.cc#L5184-L5186). Breadboard excludes captured documents from idle unloading. A separate automation session cannot release the focus emulation handle held by Playwright.

The [idle test adapter](../../qa/electron/residency.ts) uses the Playwright 1.62.1 session of the identified synthetic Garden to turn off that session's own focus emulation. It checks the origin, route and document, then requires Electron to report no remaining capture. This depends on Playwright internals and fails if the interface changes. It never overrides Breadboard's eligibility checks. The [standalone 30-minute comparison](standalone-residency-2026-12-14.md) applied the same checks to all 14 unprotected inactive fixtures other than Terminals. The earlier closure and rapid trials retained Playwright's default focus emulation. It may affect absolute memory use. The two shell runs used a separate driver.

### Corrected idle trial

The [next idle run](garden-idle-focus-2026-12-14.json) verified that the inactive Garden's capture status changed from true to false when the driver released its own focus override. All other observed protection signals were unchanged. The ten-minute sample recorded 1,358 MiB of renderer and graphics commit and 12,505 MiB of free system commit. At the eleven-minute sample the Windows reserve check stopped the fixture before it could revisit the Garden. The failed sample was never added to the memory series. The test now saves the phase and available headroom separately when this happens. No change was made to the reserve, the idle delay or capture protection.

The first retry never launched. The host check showed 16,880 MiB of free commit. The five-tab preflight required 18,745 MiB and the full 26-tab standalone trial required 26,169 MiB. The host still had about 10.7 GiB of physical RAM available. Commit was the constraint.

### Returning after a natural unload

The [next attempt](garden-return-2026-12-14.json) passed the same preflight and completed with default protections and the standalone 13 December build. The driver relinquished its own focus override for the oldest eligible inactive Garden. One of the five Gardens was recreated when selected. The other four retained their documents.

| From selection to | Recreated Garden, one trial | Loaded Gardens, four trials |
| --- | ---: | ---: |
| Shell presentation acknowledged | 288.2 ms | 2.2–26.2 ms |
| Composer ready | 797 ms | 25–60 ms |
| First successful click | **860 ms** | **42–83 ms**, median 61 ms |

Combined renderer and graphics commit went from 1,419.47 MiB at 607 seconds to 1,325.96 MiB at 660 seconds. The renderer count fell from 14 to 13. Renderer commit fell 93.38 MiB and GPU process commit fell 0.13 MiB. The first sample after revisiting all five measured 1,730.84 MiB, with 14 renderers again. After 50 more switches it measured 1,632.85 MiB. All 50 clicks reached the selected live composer, taking 18.3 ms at the median and 29.4 ms at p95 with the shorter known-document check.

This is one natural unload on a development build. Other system activity varied during the run. The first-click times include automation overhead and exclude physical Windows pointer routing. The released commit was transient and the 799 ms delay relative to the loaded median argues against earlier unloading. The trial predates the new Garden reader, sidebar query, and late-input guards. The [separate reader comparisons](garden-reuse-2026-12-14.md) describe their own test conditions.

## Fast return design

1. **Reuse a compatible pane.** [VS Code selects an existing editor pane](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/parts/editor/editorPanes.ts#L295-L445), joins an in-flight open for the same input and cancels superseded operations. [Its text editor checks cancellation before binding the document](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/files/browser/editors/textFileEditor.ts#L96-L145). Start with a read-only Garden pilot and maintain a separate live pane for each side of a split. Keep tab history, scroll, selection and a small authorized data model per logical tab. Confirm account, access and content revision before showing any cached data. Keep edit, upload, media and agent sessions on the existing path.
2. **Preserve the visible frame through handoff.** [Firefox keeps the last visible tab briefly](https://github.com/mozilla-firefox/firefox/blob/main/browser/components/tabbrowser/AsyncTabSwitcher.sys.mjs#L309-L439) while it waits for the selected tab's layers. [Its warmup](https://github.com/mozilla-firefox/firefox/blob/main/browser/components/tabbrowser/AsyncTabSwitcher.sys.mjs#L879-L929) applies to an existing panel. The separate [lazy-tab speculative connection](https://github.com/mozilla-firefox/firefox/blob/main/browser/components/sessionstore/SessionStore.sys.mjs#L6044-L6104) can use the network. Breadboard already [keeps the previous page through reveal](../../desktop/src/main/tab-manager.ts). Its loopback preconnect [showed no reliable benefit](desktop-tab-resources-2026-12-13.md#prediction-costs). Keep arbitrary site navigation out of hover and never route input to stale content.
3. **Avoid repeated cold starts.** [Chromium checks revisit frequency before starting a discard timer](https://github.com/chromium/chromium/blob/main/chrome/browser/performance_manager/policies/memory_saver_mode_policy.cc#L137-L156). [Discarded tabs still need a load](https://github.com/chromium/chromium/blob/main/chrome/browser/resource_coordinator/tab_lifecycle_unit.cc#L162-L182). Preserve the warm set and explicit protections. Under pressure, prefer candidates with a low measured return cost and little recent use. Never trade away an active stream, unsaved state, private browsing isolation or an explicit keep-loaded preference.
4. **Measure first successful input.** Gate every result on the selected tab and document generation. Record activation, correct live pixels, restored content and the first trusted click separately. Check a rapid A→B→A sequence, split view and first keystroke. Require unchanged median and p95 for tab switching. The 5% allowance applies only to Liquid Glass. [Codex desktop's UI is private](https://github.com/openai/codex/discussions/16538), so its public CLI cannot verify desktop tab behavior.

### First experiment for a reusable Garden view

The [first file-reader experiment](garden-reuse-2026-12-14.md) isolated the display and input cost of reusing Electron views. Both the single-pane and split-pane alternatives were slower than resident documents. The [full-workspace trials](garden-workspaces-2026-12-14.md) then tested empty private Gardens. Replacing the whole route reached 41.4% less settled renderer and GPU commit with eight workspaces but took 115 ms at p95 for repeated clicks. Two recent panes kept most switches fast but saved 34.3% and took 160–168 ms on the first two replacements. Keep these trials out of the default desktop.

The [direct binding trial](garden-binding-2026-12-14.md) shared a renderer across seven protected empty Gardens. Settled renderer and GPU commit fell 17.4% across 26 destinations and first-click p95 rose from 38.3 to 87.0 ms. Keep the existing desktop behavior. The selection tests cover delayed A → B → A responses and owner validation. Populated content still needs checks for revocation while hidden, logout, changed content and the same Garden open on both sides with different scroll positions. Reject any stale content, lost keystroke or click delivered to the previous Garden.

The [Garden route](../../dashboard/src/app/gardens/%5BclusterSlug%5D/page.tsx) checks access and calls [wakeGardenMediaDrive](../../dashboard/src/lib/media-drive-wake.ts). Loading the route on hover can wake an external disk. Limit speculation to data that is already local and safe to read. Recheck access before attaching a model. Keep the selected chat, scroll anchor and focus target separate for each tab. A draft, upload, recording or agent session excludes the tab from this pilot.

[qutebrowser's optional lazy session restore](https://github.com/qutebrowser/qutebrowser/blob/main/qutebrowser/misc/sessions.py#L350-L500) preserves zoom and scroll in history and inserts a lightweight placeholder. That makes startup cheaper in principle, while the actual page still has to load. Breadboard already defers startup documents. The measurement that matters here is the first successful interaction with the correct live document.

The [comparison tool](../../qa/electron/summarize-residency.mjs) flags increases in median and p95 shell response, readiness by page type, and first successful Garden click. It compares destinations even when a new policy changes which pages need a reload. A lower shell time cannot hide slower interaction. Check actual display frames and OS input separately. One pair alone cannot establish parity.

## An earlier restore check on a real PDF

The [desktop restore path](../../desktop/src/main/tab-lifecycle.ts) now has an opt-in way to interrupt one retry interval. It uses a one-use request ID for the current page. The host checks sender, tab, navigation generation and request ID, then repeats the normal access, selection and document checks before applying state. Input from the user still cancels a late restore. The original fallback deadlines remain in place. The progress bar and animation timings are unchanged.

The first version listened for the end of the progress bar. Its 100 ms settling period meant that it never interrupted a retry in five trials. A second version listens for the underlying document to finish its initial work. [Both series](restore-ready-2026-12-14.json) include one unchanged pair and five alternating pairs with a fresh headless Edge context per arm. The [viewer test](../../dashboard/tests/helpers/pdf-return.mjs) uses the real PDF.js worker, a generated 64-page document and the host retry schedule. Messages between the simulated shell and the viewer stay in the same JavaScript context. Each arm checked pending saves, page 37, zoom, rotation and offset, a trusted Next click to page 38 and the first edit during late restoration.

| Median time in the second series | Timer only | Document signal |
| --- | ---: | ---: |
| First probe to applied state | 132.2 ms | 110.4 ms |
| Navigation to page 37 rendered | 372.9 ms | 356.1 ms |
| Navigation to visible, restored page with progress settled | 439.8 ms | 457.1 ms |
| Next click to page 38 ready | 5.9 ms | 5.6 ms |

The signal fired in all five candidate trials. The worst Next click rose from 6.8 to 7.4 ms. This small sample, taken with another shell fixture resident and variable system load, does not establish a reliable interactive win. Leave `BREADBOARD_TAB_READY_RETRY` off. It requires the existing opt-in `BREADBOARD_TAB_RESTORE` and an eligible document. No broader offloading was enabled. The prebuilt standalone and shell runs on this date predate this trial.

The 27 desktop checks passed on rerun. One earlier integration run timed out because the tab-manager fixture referenced an out-of-scope variable while trying to report an error. The fixture now preserves the first failure even when a window is already destroyed. The original trigger could not be recovered from that failed run.

## Reproduction

Use an isolated Windows desktop and the same prebuilt dashboard, runtime and desktop in both arms. These tests use no Windows pointer input. The [summary tool](../../qa/electron/summarize-residency.mjs) accepts a fresh output filename followed by the two report paths printed by the runner.

```powershell
$env:BREADBOARD_QA_RESIDENCY='defaults'
$env:BREADBOARD_QA_RESIDENCY_TABS='26'
$env:BREADBOARD_QA_DEFAULT_KEEP='0'
foreach ($case in @('close-gardens','close-pdfs')) {
  $env:BREADBOARD_QA_RESIDENCY_SCENARIO=$case
  node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
  if ($LASTEXITCODE -ne 0) { throw 'Diagnostic incomplete' }
}
```

For a matched long run use scenario `soak` and compare `rollback` with `defaults` in fresh profiles on identical builds. This comparison toggles native commit checks, status batching, Recall history and health sharing, and hidden Glass scheduling. Both arms retain the same compiled dashboard code. It cannot isolate the Garden and cache changes. The runner reports a DOM probe for all destinations and checks trusted composer clicks on Gardens. Real pointer hit-testing and frame timing remain separate checks.

Run `node dashboard/scripts/measure-pdf-ready-retry.mjs desktop/.tmp/new-pdf-ready.json` with an unused output path to repeat the second PDF series. The earlier progress-bar trial was superseded.

For the Garden tests set `BREADBOARD_QA_RESIDENCY_TABS=5`, `BREADBOARD_QA_DEFAULT_KEEP=1` and `BREADBOARD_QA_RESIDENCY=defaults`. Run the same investigation with `BREADBOARD_QA_RESIDENCY_SCENARIO=return` for eleven minutes or `BREADBOARD_QA_RESIDENCY_SCENARIO=rapid` for rapid selections, typing and explicit reopen checks. The rapid trial uses an empty Garden separate from the two used for typing. It never submits a message.
