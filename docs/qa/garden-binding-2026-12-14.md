# Switching Gardens in a shared renderer

14 December 2026 · Windows · Electron 43.8.10 · hardware compositing · 60 Hz at 125%

**Keep the shared renderer off.** In the [mixed comparison](garden-mixed-mounted-2026-12-14.json), renderer and GPU commit fell **17.4%** one minute after switching. First-click p95 more than doubled, from **38.3 to 87.0 ms**. The first correct pixel was also slower. Current tabs, protection and offload timing stay unchanged.

## Mixed workload

Both arms visited nine Gardens, four 64-page PDFs, two Terminals, Plan, Settings and nine local sites. The control had 26 shell tabs and nine explicit keep-loaded choices. The experiment served **26 destinations from 20 shell tabs**. Seven protected empty private Gardens shared one protected guest. Each retained its own mounted, identity-checked view. The experiment kept the other two Gardens in separate guests. Three shell tabs were pinned, covering the same nine destinations. This tests resource cost and switching in a prototype. It cannot verify 26 independent tab controls or qualify for the relaxed click threshold.

| Checkpoint | Control MiB | Shared MiB | Combined reduction |
| --- | ---: | ---: | ---: |
| After a minute of reading | 3,364 | 2,698 | 19.8% |
| Revisited all 26 destinations | 4,286 | 3,493 | 18.5% |
| After 50 more switches | 3,791 | 3,250 | 14.3% |
| 15 seconds later | 3,619 | 2,988 | 17.4% |
| 60 seconds later | 3,614 | 2,986 | 17.4% |
| Restored | 3,701 | 3,067 | 17.1% |

Combined commit is Windows private bytes across renderer and GPU processes. At 60 seconds the renderer count fell from 36 to 30. Renderer commit fell from 2,492 to 2,017 MiB and GPU commit from 1,123 to 968 MiB. The experiment still needed a further **817 MiB** to meet 40% at this checkpoint. The Garden renderers accounted for 498 MiB of the 629 MiB saving. At the same checkpoint the four PDF renderers together held 445 MiB, the two Terminals 252 MiB and the prepared home page 145 MiB. Even the entire PDF renderer allocation is smaller than the gap. Only a fraction of those allocations could be reclaimed while preserving the pages.

Tree commit fell from 6,463 to 5,909 MiB. Private working set fell from 4,472 to 4,005 MiB. Reading CPU was similar at 21.74 and 21.68 CPU seconds per minute. This short pair with process churn cannot establish a CPU saving.

| Measurement | Samples per arm | Control median / p95, ms | Shared median / p95, ms |
| --- | ---: | ---: | ---: |
| Verified composer ready | 50 | 17.1 / 21.4 | 60.1 / 69.7 |
| First trusted click | 50 | 21.2 / 38.3 | 72.5 / 87.0 |
| First correct shell pixel | 20 | 43.1 / 50.8 | 97.9 / 122.9 |
| Correct pixel through click | 20 | 48.3 / 54.9 | 106.7 / 137.3 |

The timer includes selection and verification. Every measured click focused the expected composer. Neither arm sampled an outgoing or unexpected color in the two-color shell capture. The probe checks a marker in the selected view and cannot rule out a transient between captures. No document was replaced. The driver verified all 87 protected selections in each arm, including marker setup and warmup. No test in this series ran to 15 or 30 minutes.

Requests rose from 58 to 264 during the 50 switches. These include unrelated app traffic. The trial made 50 owner-list reads and 100 session reads. Both mixed runs had nine unavailable video-transcription responses, one failed crumbs request, two unauthorized startup requests related to voice and some missing favicons. The monitored recommendations and agency endpoints reported no errors. The isolated build predates the new inbox and navigation query changes.

## Eight empty Gardens

Each run has a constant controller plus eight unpinned test Gardens. All comparisons use the same separate-tab control. The timer spans deliberate selection through the first trusted click on the chosen composer's live textarea. After opening and after the eight ordered revisits we allowed 15 seconds to settle. We then alternated 50 times between the first two Gardens at 125 ms intervals and measured another 60 seconds. CPU is process-tree CPU seconds over that final minute. Requests count the whole app during the switching series. Nearest-rank p95 for eight revisits is the slowest revisit.

| Configuration | Combined MiB at 60 s | Saving | Revisit p95, ms | Repeated median / p95, ms | Requests | CPU s/min |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Separate guests | 1,923 | — | 121.0 | 20.2 / 40.2 | 59 | 20.33 |
| [Keep effects running](garden-workspaces-mounted-2026-12-14.json) | 1,136 | 40.94% | 91.6 | 74.3 / 86.9 | 245 | 23.45 |
| [Pause effects](garden-workspaces-activity-2026-12-14.json) | 1,144 | 40.49% | 137.7 | 123.1 / 134.8 | 1,038 | 38.91 |
| [Pause effects, warm repeat](garden-workspaces-activity-warm-2026-12-14.json) | 1,146 | 40.42% | 140.1 | 123.7 / 134.4 | 1,037 | 21.20 |
| [Mount only the selected view](garden-workspaces-fresh-2026-12-14.json) | 1,123 | 41.60% | 110.6 | 103.6 / 113.9 | 1,050 | 26.47 |

Recreating each Garden saved only 13 MiB more at 60 seconds than leaving all eight mounted. The latter saved 42.1% after opening, 40.6% after revisits and 32.5% immediately after the repeated switches. No result here establishes the 26-tab allowance.

The mounted variant keeps hidden views inert with no layout, leaving their effects running. React Activity pauses effects when hidden. The fresh variant mounts only the selected component, so it is ineligible for a protected tab. All three use a fresh same-origin owner check and change the selected Garden within a single document. Only the mounted variant was tested with the full destination mix. The control in this section has a different workload and p95 from the mixed control.

The first mounted run stopped on the second open with an inactive view still in use. The revised probe fails immediately if a hidden view is interactive or has geometry. If the browser has yet to clear focus, it waits up to the existing readiness timeout, charges the full wait to the selection and checks all conditions again. It never forces a blur or retries a failed click. The completed mounted run passed. The resident control has no inactive view in its selected document.

The first Activity run encountered 22 gateway errors on startup. The repeat had no startup gateway errors and still produced 1,037 requests and a 134.4 ms p95. Both Activity runs and the fresh run had 67 unavailable video-transcription responses each, compared with nine for separate guests and nine when keeping effects active. Service availability and process churn limit CPU interpretation. The experiments cover generated data only.

## Method and reproduction

Use the [standalone setup](rebuilt-residency-2026-12-14.md) with a disposable copy of the dashboard and one fixed shell. In the copy only, place the [test adapter](../../dashboard/tests/helpers/workspace-binding.tsx) alongside `src/app/gardens/[clusterSlug]/page.tsx` as `workspace-binding.tsx`. Change that page's import of `./workspace-client` to `./workspace-binding` and include the [selection coordinator](../../dashboard/src/lib/garden-workspace-selection.ts). Build once with `node desktop/scripts/build-dashboard.mjs` from the copy's repository root. The adapter wraps the same real client in every arm. The product page has no import of the adapter.

Set `BREADBOARD_QA_RESIDENCY_ROOT` to the prepared isolated root. When using a separate built shell, set `BREADBOARD_QA_RESIDENCY_SHELL` to that fixed copy. Run from the working checkout, using a fresh fixture profile for each arm.

```powershell
$env:BREADBOARD_QA_RESIDENCY='defaults'
function Measure-GardenWorkspace([string]$mode) {
  $env:BREADBOARD_QA_WORKSPACE=$mode
  node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
  if ($LASTEXITCODE -ne 0) { throw 'Incomplete Garden run' }
}
$env:BREADBOARD_QA_RESIDENCY_SCENARIO='workspace'
$env:BREADBOARD_QA_RESIDENCY_TABS='9'
$env:BREADBOARD_QA_DEFAULT_KEEP='1'
foreach ($mode in @('resident','activity','mounted','fresh')) { Measure-GardenWorkspace $mode }
$env:BREADBOARD_QA_RESIDENCY_SCENARIO='mixed-workspaces'
$env:BREADBOARD_QA_RESIDENCY_TABS='26'
$env:BREADBOARD_QA_DEFAULT_KEEP='0'
foreach ($mode in @('resident','mounted')) { Measure-GardenWorkspace $mode }
```

For each trial run `node qa/electron/summarize-residency.mjs new-output.json control/tab-residency.json trial/tab-residency.json` with the matching resident control. The [summarizer](../../qa/electron/summarize-residency.mjs) checks the build, display, renderer roles, workload and input counts. The [driver](../../qa/electron/workspace-residency.ts) checks owner, Garden, document, active composer and hit target. A weak reference to each protected view detects replacement without preventing collection.

The [coordinator tests](../../dashboard/tests/garden-workspace-selection.test.mjs) cover an obsolete result arriving after a new selection, changed identity and access, cancellation and owner disposal. The [browser tests](../../dashboard/tests/workspace-binding-browser.test.mjs) use a stateful stand-in to check effects, drafts and revocation. None of these trials establishes support for populated Gardens, split panes, live changes to permissions, draft recovery, per-tab history, desktop bridges or crash isolation. The tests use Electron input, with no physical pointer or Liquid Glass measurement.
