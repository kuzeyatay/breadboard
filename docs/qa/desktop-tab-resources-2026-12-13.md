# Desktop CPU, memory and tab recovery

13 December 2026 · Windows · Electron 43.8.10 · [Sanitized results](desktop-tab-resources-2026-12-13.json) · [Release criteria](../CPU_MEMORY_PLAN.md)

**Keep the current tab scheduling defaults.** The new comparisons below measured fewer messages, fewer spare processes and lower CPU in specific conditions. They also measured slower first clicks near the tail. The separate runtime and dashboard defaults are listed in the [plan](../CPU_MEMORY_PLAN.md).

## Matched policy decisions after the restart

The [sanitized results](matched-performance-2026-12-13.json) compare one policy at a time in the same compiled desktop. Test windows used isolated pages, 125% scale and a 60 Hz display. No Windows pointer input or real account was used. The six-tab test ran twelve fresh processes. Each 26-tab test reused one population throughout, so both modes had the same documents, pin choices and initial history. Both experiments started with two unchanged controls, then alternated the order of five pairs of 50 switches. Startup and warmup observations remain separate.

| Test | Original | Candidate | Decision |
| --- | ---: | ---: | --- |
| Six tabs, median CPU ms per 50 switches | 2,649 | 2,515 | 5.1% lower. All 1,200 pixel checks passed. |
| Six tabs, median first matching frame p50 / p95 | 10.1 / 17.3 ms | 10.0 / 17.3 ms | No measured p95 change in this population. |
| 26 tabs, median state messages per 50 switches | 950 | 200 | Fewer messages in all ten pairs. |
| 26 tabs, first series, median CPU seconds per minute | 25.05 | 21.97 | Lower CPU in all five pairs. |
| 26 tabs, second series, median CPU seconds per minute | 29.75 | 23.14 | Lower CPU in all five pairs. |
| 26 tabs, first series, first-click p50 / p95 | 21.0 / 33.4 ms | 20.7 / 34.1 ms | Repeat to check the slower tail. |
| 26 tabs, second series, first-click p50 / p95 | 22.9 / 34.1 ms | 22.5 / 35.3 ms | Leave notification coalescing off. |

First-click percentiles pool 250 switches per arm per series. The median of per-run p95 values also rose, by 0.1 and 0.8 ms respectively. The two unchanged six-tab p95 results differed by 0.7 ms. The two unchanged first-click p95 results in the first 26-tab test differed by 9.6 ms. These small differences do not prove a visible slowdown, but neither series demonstrated p95 parity. The 5% allowance applies only to Liquid Glass. Every measured switch waited for live destination pixels and verified the click count and position. Both sets of 26-tab trials completed without an unexpected color or lost click. CPU includes readbacks, test pages and the shell, so the two switching fixtures are comparable only within their own pairs.

After the first 26-tab series, the same desktop ran two unchanged minimize cycles and five matched sets of three configurations. Each cycle waited for idle eligibility, measured five seconds while minimized, restored the window, checked the active page's pixels and immediately exercised four switches. The spare pool had to be full before another run could start.

| Median measurement | Original | Throttle | Trim spares |
| --- | ---: | ---: | ---: |
| Private commit while minimized, MiB | 1,238 | 1,239 | 1,188 |
| CPU seconds per minute while minimized | 0.688 | 0.345 | 0.690 |
| Restore to correct pixels, ms | 74.6 | 67.1 | 65.8 |
| First successful switch after restore, ms | 13.7 | 16.3 | 22.4 |
| CPU ms through four switches and replenishment | 547 | 563 | 828 |

The idle CPU measurement is near the Windows counter resolution. Post-restore CPU includes surviving and new processes and may miss short-lived ones. Trimming saved about 49 MiB before rounding but increased replenishment work. Both policies worsened median first-switch time. Neither is enabled. These short trials do not replace the longer residency and packaged tests.

### CAD pointer checks

The [preload comparison](desktop-preload-2026-12-13.json) used a fresh 26-tab session for each arm. The original preload starts a 100 ms timer even when it has no pointer position. The experiment starts that timer on mouse or pen input and stops it on pointer exit, blur or a visibility change. The two compiled inputs differed only in this code and the source map footer. The new behavior remains opt-in.

An initial run stopped before warmup on a white source pixel. The complete rerun waited for the initial source to become visible and recorded that wait separately, ranging from 11.2 to 107.5 ms. Every measured switch still had to find the correct source immediately, see live destination pixels and deliver the first click at the expected scroll position. All 600 passed including the two unchanged controls. The p95 of those controls differed by 7.3 ms.

| Five alternating pairs | Original | On demand |
| --- | ---: | ---: |
| Reading CPU seconds per minute, median of six-second windows | 7.70 | 8.13 |
| First correct pixels p50 / p95, ms | 29.7 / 33.1 | 29.6 / 33.2 |
| First click p50 / p95 / p99, ms | 30.6 / 34.4 / 42.4 | 30.3 / 34.7 / 49.2 |

These runs showed neither a consistent CPU benefit nor a clear improvement at the slow end of the distribution. No real CAD document was used. The production interval remains unchanged.

## What was measured

The control distribution was saved from the existing working tree before changing the tab manager. The candidate uses the same checkout with the experiments below. HEAD was `994d39ffe84c010b` with pre-existing edits. The machine exposed 16 logical processors and a 60 Hz display at 125% scale. Profiles, pages and sample data were isolated. The short comparison, switching and original return trials preceded the native visibility recovery fix and final asynchronous guard checks. The revisit drill used the rebuilt candidate.

The 26-tab fixture runs the production Electron shell and tab manager with local stand-ins for nine Garden pages, four documents, two Terminals, Plan, Settings and nine web tabs. It opens each in sequence and selects the second tab for quiet reading. Nine explicit keep-loaded choices and the two Terminal defaults are independent. Local stand-ins do not run Next.js, live streaming, recording, external networks or a representative PDF engine. Never extrapolate their memory totals to the 10.8–11.0 GiB development sample.

The Windows observer samples private bytes, private working set, handles, GPU allocations and PID start time. It excludes itself. Per-role rows count shared processes once. Unknown allocations stay in the other bucket. CPU seconds per minute measure matching processes, so intervals containing turnover are lower bounds. The diagnostic renderer counters include sampling and reveal traffic. The observer itself used 125–297 ms CPU per short phase and its slowest control sample took 6.43 seconds. Only the fixture tree is compared here.

## Short 26-tab comparison

| End of phase | Seconds | Processes | CPU seconds per minute | Private commit MiB | Private working set MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Reading, control | 21.44 | 39 | 7.741 | 1,291 | 894 |
| Reading, candidate | 15.68 | 39 | 6.456 | 1,264 | 869 |
| Minimized, control | 15.68 | 39 | 1.615 | 1,249 | 862 |
| Minimized, candidate | 15.79 | 37 | 2.256 | 1,166 | 803 |

One pair with short, unequal windows is insufficient for promotion. During 50 switches the manager dispatched 954 tab-state sends on the control and 203 on the candidate. A separate six-page fixture ran two unchanged controls followed by five alternating pairs of 50 switches. Median first matching frame p95 was 18.3 ms in both unchanged controls and 18.6 vs 19.1 ms in the pairs. Uninvolved app pages received 200 vs zero updates per 50 switches. None of the 1,200 pixel checks saw an unexpected color or reverted frame.

## Thirty minutes across the idle boundary

The candidate held nine explicit choices, three cooperative sleepers and a separately prepared Terminal. The existing ten-minute delay elapsed before the first release. One eligible document was released per sweep from minutes 11 through 22. No additional HTTP requests were observed between minutes 1 and 30. The Windows observer consumed 6.64 CPU seconds over 30 minutes. Other local tests ran during the interval, so use this series for lifetime observations only.

| Minute | Processes | Private commit MiB | Private working set MiB | Handles | Documents released |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 40 | 1,247 | 859 | 14,845 | 0 |
| 10 | 40 | 1,264 | 869 | 14,932 | 0 |
| 15 | 35 | 1,109 | 767 | 13,186 | 5 |
| 22 | 28 | 927 | 653 | 10,743 | 12 |
| 30 | 28 | 929 | 654 | 10,739 | 12 |

This is a within-run change. An unchanged build also unloads idle tabs and could reclaim the same or more memory. There is no matched 30-minute control. After the last sample, the driver incorrectly sent its first revisit through the original tab which had already been unloaded. The raw series remains marked incomplete. The driver now sends through the active document, includes the initial tab in revisits, and saves each result. That path passed the accelerated comparison below. Two repeat attempts stopped at the Windows reserve, first at launch with 10,825 MiB free and again at minute seven with 11,227 MiB free. No reserve or RAM limit was relaxed.

## Switching with physical input

The real pointer test used the unified shell and 50 presses per population per build. All 400 resident switches completed with zero unexpected pixel samples. This is one pair. Both the 5-tab and 30-tab candidate results justify further investigation. The pointer guard halted a subsequent sleep run when the pointer moved. No physical sleeping, unloaded or detached-surface pass is claimed.

| Tabs | Control visible p95 ms | Candidate visible p95 ms | Control usable p95 ms | Candidate usable p95 ms |
| ---: | ---: | ---: | ---: | ---: |
| 5 | 139.4 | 142.2 | 228.2 | 238.7 |
| 15 | 140.7 | 147.4 | 243.1 | 237.8 |
| 26 | 155.4 | 112.4 | 273.9 | 203.2 |
| 30 | 152.5 | 141.7 | 247.8 | 280.1 |

## Returning to a tab

A transparent fixture with six tabs switched through the shell, waited for the correct live pixels, sent a click to the destination WebContents and verified its handler, scroll offset and wake state. Cold trials required a different document and a positive restore acknowledgement. These times begin at script dispatch. The fixture cannot measure physical hit testing, OS focus or real page hydration.

| State | Trials | Visible p50 / p95 ms | Usable p50 / p95 ms |
| --- | ---: | ---: | ---: |
| Resident | 50 | 27.7 / 33.2 | 28.5 / 34.5 |
| Cooperative sleep | 50 | 28.4 / 45.6 | 29.0 / 47.3 |
| Unloaded | 50 | 62.8 / 113.3 | 66.3 / 115.3 |

All 150 first clicks succeeded and all 50 cold restores preserved position. The failure drill separately covered a rapid switch during a pending check, protected form input, a failed wake with retry and session-wide sleep disablement, interrupted restore, split departure, spare replenishment and a prediction with no HTTP request or document creation.

The 26-tab accelerated revisit drill advances background timestamps to exercise the existing idle checks. Both builds released the same 12 documents, preserved all nine explicit choices and accepted a scripted DOM click on all 26 revisits. Three candidate document records were applied. Cold median was 93 vs 78 ms, but the slowest native base tab took 200 vs 297 ms. Immediate post-revisit private bytes were 1,637 vs 1,670 MiB. That sample fails to establish a sustained memory win. A Chromium widget warning appeared on control, and the candidate emitted a navigation listener warning.

The separate default-pinning drill completed 26 revisits, of which 20 were cold and five applied view records. After 50 additional switches the Windows sampler measured 10,935 MiB free, below the 11,321 MiB reserve, and stopped that fixture. Its partial observations are excluded from completed comparisons. The reserve was unchanged.

## Prediction costs

A second fixture sent trusted movements to the test shell alone before 50 cold selections in each arm. The prediction arm requested preconnection on 20 sustained hovers, cancelled its bookkeeping for 10 post-dwell exits, and ignored all 20 quick crossings. Both arms observed zero additional live documents, TCP connections and HTTP requests during the dwell. Existing loopback connections were available. The ten simulated misses move away after dwell and later select that tab, so they bound the work of an abandoned prediction without representing a different next destination.

| Action | Trials per arm | Usable p50 / p95 ms without | Usable p50 / p95 ms with | Median dwell CPU ms without / with |
| --- | ---: | ---: | ---: | ---: |
| Stay over destination | 20 | 60.1 / 114.6 | 66.0 / 111.8 | 69.0 / 68.5 |
| Leave after dwell | 10 | 64.2 / 108.4 | 63.7 / 111.1 | 70.1 / 71.5 |
| Cross in 22 ms | 20 | 64.4 / 110.1 | 63.3 / 124.8 | 48.4 / 41.7 |

CPU sums the matching Electron processes across the entire hover window and includes ordinary shell work. The experiment showed no consistent latency benefit. Leave prediction disabled.

## Controls and rollback

Use disposable profiles. Unset the switches and relaunch the test instance for rollback. Public dashboard switches require rebuilding its bundle. No production profile or installed binary was changed.

| Desktop switch | Behavior when enabled |
| --- | --- |
| `BREADBOARD_CAD_HINT_ON_DEMAND=1` | Poll for the CAD hint only while a pointer position is available. |
| `BREADBOARD_COALESCE_BACKGROUND_TABS=1` | Skip duplicate pure-switch updates to uninvolved app documents. Continue sending both sides of visibility transitions. |
| `BREADBOARD_THROTTLE_MINIMIZED=1` | Allow throttling after an idle whole window has been hidden for 1.5 s. Preserve presentation leases and capture or media exemptions. |
| `BREADBOARD_TRIM_SPARES=1` | Reduce unused shell guests when minimized or under pressure. Recover with headroom hysteresis and delayed replenishment. |
| `BREADBOARD_TAB_RESTORE=1` | Capture an allowlisted, bounded, owner-scoped record from eligible internal documents. Skip release when work or state is uncertain. |
| `BREADBOARD_TAB_SLEEP=1` | Ask eligible owned documents to suspend optional work after 30 seconds outside the warm set. Chromium deep freezing is unused. |
| `BREADBOARD_TAB_PRESSURE=observe` | Record a decision without ordinary eviction. Emergency handling still applies. |
| `BREADBOARD_TAB_PRESSURE=rank` | Rank by exclusive process memory, age, reuse and restore cost. Release one per ordinary sweep and protect recently returned pages for five minutes. |
| `BREADBOARD_TAB_PREPARE=1` | Allow one loopback preconnect after a 100 ms dwell on a qualifying unloaded tab. Exiting before dwell prevents it. Chromium controls the lifetime of an already opened idle TCP socket. |

The default path includes correctness fixes for stale native visibility, accidentally waking deferred content, unsafe unload races and dirty controls. No shorter normal delay, smaller warm set, renderer consolidation, forced working set trim or visible glass cadence change was enabled.

## Validation and release blockers

The production desktop and test builds passed. All 83 targeted checks and five additional Electron integration cases passed after the background membership test was synchronized to its first pushed state. All 17 diagnostic collector checks and the QA runner type check passed. The native visibility repair passed 12 recovery checks across three runs. A targeted TypeScript check found no errors in 54 dashboard files before the final signed-out polling changes.

The memory smoke command covered the sampler. The 39 burn-in contract checks and 16 service evidence checks passed. The first standalone critical build preflight measured 11,842 MiB free against 17,465 MiB required. There is no sealed candidate executable and matching service receipt for packaged parity or the six-hour Runtime V2 burn-in. The [glass report](glass-2026-12-13.md) records the first failed comparisons and the subsequent matched 60 Hz runs that passed after the restart. The [dashboard report](dashboard-resources-2026-12-13.md) distinguishes the real PDF viewer test from local stand-in pages. No workday, battery, multi-display or production service comparison is claimed.

The development critical suite did not pass. Startup reached the local auth route, but the driver expected a former welcome label, a window ordering that predates the shared shell, and a sign-in heading that the first-owner form no longer uses. Two attempts reached the suite timeout and one encountered an Electron evaluation failure. The driver now selects the startup view, excludes the dictation and voice helpers, checks the current form, and uses the same bounded QA environment as the other flows. The Chromium DNS source filename remains logged as an error without being counted as a failed runtime service.

The failed startup runs revealed repeated signed-out work in the hidden voice renderer. The [voice checks](dashboard-resources-2026-12-13.md#signed-out-voice-companion) exercise the production effects with controlled HTTP and authentication signals. The first post-fix attempt required a fresh Electron launch. The separate preflight measured 10,301 MiB free, below the 11,321 MiB reserve even before the 3,584 MiB allowance for that fixture. Do not count the 12 unrun critical cases as passed.

### Follow-up audit

The critical onboarding journey now recognizes the current first-owner form, waits for its submit handler, checks for a successful registration response, and verifies the combined Terminal and Gardens controls. The separate older invite flow remains available. The tests below track the rerun after these changes. The [runtime report](runtime-cpu-2026-12-13.md) describes the follow-up burst eligibility fix. The [glass report](glass-2026-12-13.md) describes the separate context-loss regression test.

After the test processes exited, the system's free commit fell as low as 585 MiB. A later aggregate process ancestry check attributed about 8.1 GiB of private commit to Breadboard-related paths and 22.5 GiB to other Node and Electron processes, with no matching isolated QA process. These shifting machine-wide measurements cannot be used as a control or candidate result.

### Running build after restart

The user restarted the development app at 07:37 on 13 December. The standalone dashboard's build fingerprint matched the current inputs. The desktop entry point and tab manager were compiled at 07:36. The staged native runtime and supervisor matched the archived executable hashes, and the corresponding debug images matched the fresh Cargo release output. The lean launcher was active. No experimental performance setting was found in the Windows defaults, the observer's environment or the launcher's two environment files. A launcher-specific override or a per-profile Liquid Glass switch cannot be ruled out. The observer did not read the app's memory or profile.

[Two one-minute samples](desktop-live-2026-12-13.json) cover the same running desktop. Numbers are means of three end-of-interval readings per window. CPU is the share of the entire 16-thread machine. The executable subtotal is included in the full tree.

| Amsterdam time | Breadboard.exe commit | Full tree commit | Full tree private RAM | Full tree CPU |
| --- | ---: | ---: | ---: | ---: |
| 07:41:26–07:42:28 | 3,651 MiB | 7,463 MiB | 4,649 MiB | 8.04% |
| 07:45:30–07:46:32 | 3,558 MiB | 7,284 MiB | 4,409 MiB | 3.64% |

In the later window, 17 renderers committed 2,261 MiB, the graphics process 999 MiB and Recall 2,316 MiB. Only 370 MiB of Recall's commitment was in its private working set. Renderers used 1.47% of machine CPU. The runtime authority and supervisors used another 0.86% combined. Two processes appeared in the last interval, including a Learn worker. Their startup CPU is missing from this estimate. The observer consumed 5.22 CPU seconds in the second window outside the app tree.

The earlier development sample in the plan had 26 renderers and a different service mix. The measurements cannot establish a saving, a leak, frame quality or return latency. No tab switches, minimize events or artificial work were requested from the running app.

The follow-up Electron QA type check passed. The focused dashboard check covered 58 source files with no diagnostics. All 236 targeted native checks passed with the selected defaults and again with the two runtime switches disabled. The disposable Electron bootstrap passed against the hot dashboard. After the voice window's initial preference load it issued zero preference requests and zero calls requests in 30 seconds. The window stayed on the voice route and the main page remained signed out.

### Development compiler and account handoff

The critical test now compares all startup service IDs with the required entries in the checked-in manifest, including uniqueness. The old assertion expected 32 services and a retired service ID. There are currently 33. The check still rejects unexpected bridge commands and verifies that the two typed browser methods reject unsupported actions. The separate navigation test passed against the actual startup view.

The isolated hot build passed startup, first-owner registration, switching to the new account's home, and a refresh. Its development compiler subsequently reached the Windows job limit while the Garden test ran. The exit record reported `effective-job-limit`, a peak of 11,582,357,504 bytes and a configured and effective limit of 11,811,160,064 bytes. The earlier Electron-specific numeric overrides did not control this process. Runtime V2 supplies [its own 6 GiB Node heap setting](../../native/runtime-core/src/service_environment.rs) and [an 11 GiB hard job limit](../../desktop/runtime-v2/manifests/services.json) for the hot dashboard. The standalone dashboard's job limit is 3 GiB. Neither was raised.

The compiler belonged to an isolated test. It does not account for the original screenshot. The standalone checks use the existing compiled build without rebuilding or modifying the running account. The component measurements above and in the dashboard report cover the selected source changes separately.

The final standalone run passed **all eight critical journeys** in 1.5 minutes. It verified startup, first-owner registration and refresh, isolated Garden creation, Markdown upload and reader content, workspace refresh, Terminal opening and closing, same-profile relaunch and clean shutdown with port release. The driver now waits for the transparent preload to take over from the welcome screen, follows the account's visible home after authentication and checks the persistent upload status. The focused desktop and rendering suite passed 85 tests. Two separate default-mode browser checks required actual WebGL and passed, with all nine color samples unchanged.

### While many tabs were open

During the higher Task Manager reading, the app executable group used 6,694 MiB of private working set and 7,933 MiB of private commit. The 27 renderers accounted for 5,076 MiB of RAM and the graphics process for 1,160 MiB. The saved session had 27 tabs, nine explicit keep-loaded choices and one Terminal with default protection. The measurement did not associate individual processes with page contents.

The separate group of 36 Electron processes was the isolated tab comparison. It used about 863 MiB of RAM and exited. At 08:20, with no tab or glass benchmark running, the app executable group used 5,485 MiB of private RAM and 7,192 MiB of commit. The entire tree including services used 6,944 MiB of private RAM and 11,767 MiB of commit. The 29 renderers used 4,160 MiB of RAM and the graphics process used 883 MiB. These were uncontrolled samples of the earlier running build. The difference cannot be credited to the new source defaults.

At 09:05:49 no isolated Electron benchmark or QA processes remained. Breadboard.exe used 5,202 MiB of private RAM and 8,283 MiB of commit. The whole tree used 6,849 MiB of private RAM and 13,403 MiB of commit. The 32 renderers alone accounted for 4,403 MiB of private RAM and 6,441 MiB of commit. This final observation is also from the existing running build.

## Reproduction

Save an unchanged compiled desktop distribution separately. Replace the control directory below with that snapshot. Run each comparison serially. The sampler returns a separate scratch directory for each run. Keep raw profiles local and publish only the reduced JSON.

```powershell
npm.cmd --prefix desktop run build
npm.cmd --prefix desktop run test:build
node desktop/scripts/benchmark-tab-activity.mjs .tmp/control-dist desktop/.tmp 5 50
node desktop/scripts/benchmark-tab-activity.mjs desktop/dist desktop/.tmp 5 50
node desktop/scripts/benchmark-tab-preload.mjs desktop/dist/preload/preload.js desktop/dist-tests/src/preload/preload.js desktop/.tmp
node desktop/scripts/benchmark-tab-resources.mjs matched desktop/.tmp --tabs=26 --cycles=5 --phase-ms=5000
node desktop/scripts/benchmark-tab-resources.mjs matched desktop/.tmp --tabs=26 --cycles=5 --switches-only
node desktop/scripts/benchmark-tab-resources.mjs quiet desktop/.tmp --control=.tmp/control-dist --phase-ms=15000
node desktop/scripts/benchmark-tab-resources.mjs quiet desktop/.tmp --phase-ms=15000
node desktop/scripts/benchmark-tab-resources.mjs lifecycle desktop/.tmp --cycles=2
node desktop/scripts/benchmark-tab-resources.mjs returns desktop/.tmp
node desktop/scripts/benchmark-tab-resources.mjs predict desktop/.tmp --baseline
node desktop/scripts/benchmark-tab-resources.mjs predict desktop/.tmp
node desktop/scripts/benchmark-tab-resources.mjs revisit desktop/.tmp --control=.tmp/control-dist
node desktop/scripts/benchmark-tab-resources.mjs revisit desktop/.tmp
node desktop/scripts/benchmark-tab-resources.mjs revisit desktop/.tmp --default-keep
node desktop/scripts/benchmark-tab-resources.mjs soak desktop/.tmp
```

For an isolated development startup and 30 seconds of signed-out voice monitoring, use a fresh terminal after the desktop build. The optional probe requires the native voice window and the first preference request to have loaded. Allow for the entire hot dashboard limit plus the test shell and helpers. Prefer a prebuilt standalone run when testing the rest of the journey.

```powershell
$env:BREADBOARD_QA_IDLE_VOICE = '1'
node --input-type=module -e "import {assertWindowsCommitHeadroom} from './desktop/scripts/commit-preflight.mjs'; assertWindowsCommitHeadroom({operation:'Disposable hot QA',estimateMb:14336})"
if ($LASTEXITCODE -eq 0) {
  node qa/electron/run-qa.mjs --project=critical bootstrap.spec.ts --hot-dashboard --skip-desktop-build --workers=1 --no-trace
}

# Separate test using the already compiled standalone distribution.
node qa/electron/run-qa.mjs --project=critical journeys.spec.ts --skip-desktop-build --workers=1 --no-trace
```

Omit `--phase-ms` in quiet mode for a five-minute warmup and five minutes each of reading and minimizing. Add `--baseline` to test the same compiled distribution with switches off. For a separate physical run follow the [dedicated desktop instructions](../CPU_MEMORY_PLAN.md#runbook). The physical driver also supports `--sleeping`, `--unloaded` and `--evicted` in separate runs. Use `node desktop/scripts/summarize-tab-resources.mjs` with named inputs such as `baseline=path/to/report.json`, `returns=path/to/returns.json` and a new `out=summary.json`.
