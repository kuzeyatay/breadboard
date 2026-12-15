# Sharing tab updates across readers

15 December 2026 · Windows · Electron 43.8.10 · 60 Hz at 125% · isolated standalone dashboard

**Keep the single subscription in the dashboard source. Keep both renderer limits off.** First-click p95 improved in both orders with shared callbacks. The change saved 0.4–1.0% of renderer and graphics commit one minute after switching. The two process limits saved much more, but both missed the 40% target and delayed clicks. All six launches completed every first click. No new settings were applied to the installed app.

## One subscription per page

The [first pair](tab-event-return-2026-12-15.json) ran individual callbacks first. The [repeat](tab-event-repeat-2026-12-15.json) ran them last. Each cell gives individual / shared results. Memory values combine Windows private bytes of unique renderer and GPU processes. All four launches used 36 renderers and hardware graphics.

| Metric | First pair | Reverse order |
| --- | ---: | ---: |
| Reading, MiB | 3,236 / 3,280 | 3,476 / 3,259 |
| Immediately after revisiting all tabs, MiB | 4,047 / 4,165 | 4,306 / 4,153 |
| Settled, MiB | 3,561 / 3,524 | 3,595 / 3,582 |
| Settled renderer commit, MiB | 2,483 / 2,430 | 2,487 / 2,451 |
| Settled GPU commit, MiB | 1,079 / 1,095 | 1,108 / 1,131 |
| Reading CPU seconds per minute | 30.46 / 21.47 | 27.80 / 21.51 |
| CPU seconds for 50 switches | 18.44 / 16.78 | 16.23 / 17.84 |
| First-click p95, ms | 30.1 / 28.7 | 57.0 / 34.4 |
| First correct pixel p95, ms | 62.9 / 46.7 | 38.4 / 52.5 |
| Correct pixel through click p95, ms | 70.7 / 54.6 | 49.8 / 60.8 |
| Garden return through first click p95, ms | 138 / 171 | 186 / 184 |
| Slower of two Terminal returns, ms | 121 / 243 | 323 / 202 |

Pooling the 100 synthetic first clicks per policy gives 41.1 / 32.8 ms at p95 and 23.8 / 23.0 ms at the median. Across 40 separate shell marker probes per policy the first correct pixel took 62.9 / 52.5 ms at p95. Three outgoing color samples appeared with individual callbacks and four with shared callbacks. No unexpected colors were sampled. The slower individual Terminal returns and the pixel p95 changed direction between pairs. These samples cannot establish consistent visual parity.

The [single subscription](../../dashboard/src/lib/desktop-tab-events.ts) reduces copies through Electron's preload bridge. The [isolated delivery benchmark](renderer-updates-2026-12-15.md#sharing-an-update-inside-a-page) measured a large saving for that operation. Whole-tree CPU for 100 switches totaled 34.67 / 34.63 seconds. Reading CPU fell in both comparisons, but service and GPU work varied too. The first pair recorded 358 / 258 direct sends and 752 / 752 delayed sends. The repeat recorded 258 / 258 direct sends and 752 / 752 delayed sends. The first individual run lost two processes during the switch interval. Neither process count nor background work is identical across launches.

A high-volume source of work remains. Each 50-switch interval with normal placement issued 343–354 requests, including exactly 50 document reads and 50 ingestion recovery requests, plus 55–57 unread checks. These are counts from the [request classifier](../../qa/electron/request-categories.ts). They justify checking which repeated reads can share in-flight work without missing external updates.

### Returning to a Garden with no pending uploads

The [upload recovery hook](../../dashboard/src/app/components/use-garden-upload-recoveries.ts) now preserves its snapshot when a successful focus read returns an empty list for the same Garden and the current list is also empty. It still performs each read, applies a changed list and checks for settled jobs. This change followed the six standalone runs above.

In the [browser fixture](../../dashboard/tests/garden-upload-recoveries-browser.test.mjs), 50 simulated focus changes after an upload settled caused 50 requests with both versions. The original component committed 50 more React updates, increasing the count from 3 to 53. The revised component stayed at 3. The next focus discovered a newly queued job. Outages, retries, old Garden replies, refresh and tab closure passed in the 11 related checks. This measures a component update count. Its effect on desktop CPU, memory and first input needs a new build.

## Fewer renderer processes

The [four-process request](tab-event-four-2026-12-15.json) and [six-process request](tab-event-six-2026-12-15.json) both enable Chromium's low-memory device mode. The [limit](../../qa/electron/renderer-policy.cjs) is a soft request. The actual number of renderers was 12 and 15. Both use the shared tab subscription, ordinary background broadcasts and the same control. The [previous experiments](renderer-pressure-2026-12-14.md#process-reuse-with-26-live-tabs) explain the policy and isolation limits.

| Metric | Normal placement | Request four | Request six |
| --- | ---: | ---: | ---: |
| Reading, MiB | 3,280 | 2,232 | 2,355 |
| After revisits, MiB | 4,165 | 2,658 | 2,807 |
| Settled, MiB | 3,524 | 2,300 | 2,387 |
| Settled saving | — | 34.75% | 32.27% |
| Settled renderer / GPU commit, MiB | 2,430 / 1,095 | 1,381 / 919 | 1,528 / 859 |
| Settled tree commit / private RAM, MiB | 6,381 / 4,493 | 5,144 / 3,312 | 5,233 / 3,359 |
| Reading CPU seconds per minute | 21.47 | 23.02 | 25.77 |
| CPU seconds for 50 switches | 16.78 | 29.17 | 23.69 |
| Click p50 / p95, ms | 23.0 / 28.7 | 46.5 / 91.4 | 26.3 / 53.5 |
| Correct pixel p95, ms | 46.7 | 105.9 | 55.9 |
| Correct pixel through click p95, ms | 54.6 | 179.7 | 67.9 |

The two destinations shared one renderer in the four-process trial. Its largest group included six Gardens, voice and dictation. The six-process trial kept the two destinations in different processes. Its largest group included two Gardens, a PDF, voice and dictation. All 26 original documents survived in both. The four-process run used a native view for three site opens when no warm web guest was ready. The six-process run took 7.0 seconds for its settled Windows sample, after measuring the clicks. The timing and safety of larger shared groups on a real account remain unverified.

The four-process request missed 40% by 264 MiB during reading, 159 MiB after revisits and 185 MiB after settling. The six-process request missed by 387, 308 and 272 MiB. Its first-click p95 would be inside twice the control's 28.7 ms. The agreed higher limit requires 40% savings at all three long-run checkpoints. Neither trial qualified for the longer soak or a change to the default process model.

## A missing server module

The [later recursive check](standalone-chunks-2026-12-15.md) found a further missing lazy module in the nested server-rendering directory. The five repairs below covered the top-level files. The archive has been preserved as measured.

The cold launch hit timeouts, missing assets and a 500 from `/api/crumbs`. It completed all 50 clicks but is excluded from all comparisons. The generated route required `[root-of-the-server]__0.dbm2b._.js`, which was present in the compiler output and absent from the standalone copy. The build omitted five generated modules in total. The [server trace rules](../../dashboard/next.config.ts) matched `.db`, `.md` and `.pem` inside the filenames when Next used substring matching. The [regression test](../../dashboard/tests/external-runtime-trace-contract.test.mjs) exercises the installed matcher with those exact names, local files, directories and SQLite sidecars.

All six measured launches used dashboard fingerprint `a8dc408c6904a699e26a342059d052115e1a445f7fa677c4ca5bd877f99d726f` with the same five JavaScript modules restored from the same compiler output. I verified the SHA-256 hashes of the five copies. The original build manifest predates this repair. Running the installed Next matcher over all 27,290 top-level server JavaScript filenames reproduced all five false exclusions under the old rules and zero under the new rules. The standalone directory contained those same 27,290 filenames after repair. A fresh standalone build is still needed to verify automatic packaging end to end.

No measured run repeated the missing chunk or cold-launch static asset errors. Each logged nine unavailable transcription responses, two unauthorized voice requests, two or three missing favicon responses and 2–16 Chromium widget warnings. Monitored recommendation and agency requests had no server errors. Keep the widget warnings open for physical input and lifecycle testing.

## Build and method

Both conditions use the same standalone dashboard and unpackaged Electron shell. The build selected `NEXT_PUBLIC_BREADBOARD_SHARE_TAB_EVENTS=qa`. Only this test build reads `breadboard:qa-tab-events` at the first subscription. Normal builds use a fixed policy. The [driver](../../qa/electron/specs/investigation/tab-residency.spec.ts) checks the policy actually used in all nine Gardens. The comparison rejects missing observations, page replacements, different tab populations, unexpected process flags and mixed website and app renderer groups.

The [fixture](../../qa/electron/residency.ts) released Playwright's focus emulation in all 25 background documents before measurement. Previous tests left it on for the nine explicitly protected tabs and two Terminals. They can look captured to Chromium. All keep-loaded choices remain in effect. Results here must be compared within this series. The earlier series used a different dashboard, different background capture conditions and a different mix of service responses.

Each launch opened nine Gardens, four local PDFs, two Terminals, Plan, Settings and nine local sites. The reading interval was one minute. After revisiting all tabs, the driver switched between two protected Gardens 50 times and recorded the first successful composer click. It checked the shell pixels and clicks on 20 more switches after the memory measurements. The [send counters](../../qa/electron/residency-broadcasts.ts) cover only the 50 consecutive switches. The CPU interval covers the process tree, including 125 ms between switches. One minute of settling follows those switches. The pixel observations are samples and can miss frames. Physical Windows input, Liquid Glass timing, a packaged executable and 15- and 30-minute savings require separate checks.

### Repeating the comparison

Use the [standalone setup](garden-binding-2026-12-14.md#method-and-reproduction) with one fixed shell and one freshly built QA dashboard. Set the build flag above before running `node desktop/scripts/build-dashboard.mjs`. Set `BREADBOARD_QA_RESIDENCY=defaults`, `BREADBOARD_QA_DEFAULT_KEEP=0`, `BREADBOARD_QA_RESIDENCY_TABS=26`, `BREADBOARD_QA_RESIDENCY_SCENARIO=graphics-return` and `BREADBOARD_QA_BROADCASTS=0`. Set the two variables in the table for each launch. Give each run a fresh disposable profile.

| Launch | `BREADBOARD_QA_SHARE_TAB_EVENTS` | `BREADBOARD_QA_CHROMIUM_PRESSURE` |
| --- | --- | --- |
| Individual callbacks | 0 | limit-control |
| Shared callback | 1 | limit-control |
| Soft limit of four | 1 | limit-four-low-end |
| Soft limit of six | 1 | limit-six-low-end |
| Shared callback repeat | 1 | limit-control |
| Individual callbacks repeat | 0 | limit-control |

Run `node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace` once per row. Use [the summarizer](../../qa/electron/summarize-residency.mjs) with a new output path and two raw reports. Put the individual-callback control first when comparing subscriptions. For process limits, use the shared callback with normal process placement as the control. This keeps the subscription policy fixed while changing renderer placement and memory policy together.
