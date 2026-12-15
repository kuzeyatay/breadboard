# What it costs to keep a new Terminal ready

14 December 2026 · Windows · Electron 43.8.10 · 60 Hz at 125% · Isolated standalone dashboard

**Keep the prepared Terminal in normal use.** With 26 other tabs open, removing it saved a median 157 MiB of renderer and graphics commit relative to the same reduced pool with a prepared Terminal. The median time to enter one character went from 145 ms to 2,834 ms. Releasing blank guests alone saved much less and forced new websites into native views in a separate split test.

## Measuring the unused views

The [driver](../../qa/electron/residency-spares.ts) tested the same window and account throughout. It held 26 generated tabs open, including nine protected tabs, four PDF readers and two Terminals. A separate prepared Terminal sat outside the strip. Each round tried all three configurations. The six rounds covered every order once. The initial warmup was 20 seconds. Each change was followed by 2.5 seconds of settling and an observation interval of at least five seconds. The short interval means graphics allocations from earlier work could still affect the next observation.

The [measurements](terminal-spares-2026-12-14.json) show median Windows private bytes, in MiB. The two blank app guests, one blank browser guest and prepared Terminal were identified separately from the window and shell. The combined column counts every renderer and GPU process once. It includes the spares already. Each column has its own median.

| Idle configuration | Blank app views | Blank browser | Prepared Terminal | All renderers | GPU | Combined |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Full pool | 46.9 | 22.9 | 126.7 | 2,428.6 | 1,203.4 | 3,632.7 |
| One app guest, prepared | 22.9 | 0 | 130.3 | 2,375.5 | 1,219.4 | 3,596.8 |
| One app guest, cold | 22.9 | 0 | 0 | 2,244.6 | 1,182.6 | 3,435.9 |

Removing the extra app guest and browser guest saved a median **44.6 MiB** in paired differences. These ranged from a 23.4 MiB increase to a 108.2 MiB saving. Removing the prepared page as well saved **204.2 MiB** from the full pool, ranging from 182.7 to 270.6 MiB. The differences are calculated within each round before taking the median. These numbers cannot be added to the [process reuse trials](renderer-pressure-2026-12-14.md), where several documents and helpers may share a renderer.

## Opening the next tab

After measuring memory, the driver opened a 27th tab through the desktop command, checked the expected document, hit-tested Search, sent one click and one character and verified the focused input value. It closed only that temporary tab and verified the WebContents identity and document time origin of all 26 original tabs. Each opening had a visible Search field with an unobstructed hit target, a glass-ready marker and a guest view. Every character arrived. These measurements include automation overhead. The marker alone cannot establish glass frame rate, color accuracy or physical Windows pointer latency.

| Configuration | Median shell acknowledgement | Median through first character | Slowest first character |
| --- | ---: | ---: | ---: |
| Full | 117.7 ms | 149.6 ms | 274.9 ms |
| One app guest, prepared | 109.7 ms | 145.0 ms | 764.6 ms |
| One app guest, cold | 2,798.2 ms | 2,833.8 ms | 5,619.3 ms |

An initial attempt discarded the prepared page once. The app started another preparation before the observation ended. The driver rejected that sample and the final diagnostic held the preparation suspension for the cold interval. The test only changes the disposable window and leaves actual Windows memory admission checks in force.

## Preserving the browser partition

The [split fixture](../../desktop/tests/fixtures/tab-split.cjs) opened two successive browser panes against local HTML after a pressure transition. It then exercised web and mixed splits, pane selection, resizing, retained drafts and grouped navigation. Each [comparison](terminal-spares-split-2026-12-14.json) used four alternating pairs in new Electron profiles. Times measure the command until the tab was ready with no pending handoff. The fixture polls every 20 ms, so small differences have limited precision. Native fallback counts cover both browser panes in all four trials per arm.

| Comparison | First pane median | Second pane median | Native fallbacks |
| --- | ---: | ---: | ---: |
| Full pool, initial control | 312.5 ms | 98.5 ms | 0 of 8 |
| No browser spare | 279.5 ms | 125 ms | 8 of 8 |
| Full pool, repeat control | 301 ms | 85.5 ms | 0 of 8 |
| One app and one browser spare | 256.5 ms | 96.5 ms | 0 of 8 |

## Revised pressure experiment

The [tab manager](../../desktop/src/main/tab-manager.ts) and [guest pool](../../desktop/src/main/unified-surfaces.ts) retain the existing default. Set `BREADBOARD_TRIM_SPARES=1` for the experiment. Removing the variable restores ordinary pool behavior. On entry into the reduced tier below 8,192 MiB of commit headroom, an otherwise unconstrained active window keeps one blank guest per partition. A finished, painted Terminal remains available for one open. An unfinished one is cancelled. Automatic replacements wait until the existing recovery threshold of 8,448 MiB. A second new Terminal during that interval can still open cold.

Below 4,096 MiB the empty tier releases all spares. Its recovery threshold remains 4,352 MiB. A separate surface governor can still require immediate release. Critical and emergency surface pressure, session changes, private windows and authentication invalidation keep their existing controls. The minimized pool behavior is unchanged. The earlier [minimized-window trials](desktop-tab-resources-2026-12-13.md) observed slower switches after replenishment.

The [prepared page fixture](../../desktop/tests/fixtures/new-tab-preparation.cjs) failed the new retention assertion before the change. It passed after the change with the next response held, cancellation of an unfinished replacement, pressure escalation, recovery and invalidation checks. This fixture uses lightweight HTML. Its latency cannot stand in for the standalone dashboard.

### Measuring the revised policy

The [six alternating pairs](terminal-pressure-2026-12-14.json) used a fresh isolated copy of the same staged desktop with the updated tab manager and unified surfaces. Both conditions started each measurement with a fully painted Terminal. The driver limited the headroom reported to this test tab manager to 6,144 MiB for the treatment. It left actual Windows memory, background service admission, the surface governor and the external reserve check alone. The driver required real headroom of at least 8,448 MiB for both conditions. No production memory thresholds were changed.

| Median measurement | Ordinary headroom | Simulated moderate pressure |
| --- | ---: | ---: |
| Renderers | 36 | 35 |
| Blank app guests | 45.7 MiB | 23.1 MiB |
| Blank browser guest | 26.1 MiB | 26.1 MiB |
| Renderer commit | 2,447.4 MiB | 2,410.0 MiB |
| GPU commit | 1,230.2 MiB | 1,235.3 MiB |
| Combined commit | 3,690.8 MiB | 3,655.3 MiB |
| Shell acknowledgement | 110.7 ms | 106.0 ms |
| Through first character | 139.9 ms | 132.3 ms |

Within pairs, renderer savings ranged from 1.8 to 40.5 MiB with a median of 28.2 MiB. Combined savings ranged from a 24.1 MiB increase to a 71.4 MiB decrease. Four pairs used less combined commit and two used more. The median paired reduction was **44.1 MiB, or 1.19%**. The first character arrived after at most 269.6 ms with ordinary headroom and 137.7 ms in the trial. Two paired comparisons favored the control by 0.5 and 14.8 ms. With only six opens per condition and no physical input measurement, these times do not establish parity.

All 12 launches claimed the existing prepared document and accepted input with the glass marker present. All 26 original documents survived every round. The driver confirmed that no replacement started under the simulated pressure. This experiment measures the first launch after entering pressure. Repeated new tabs before recovery can still pay the full cold cost. The short sampling interval cannot establish sustained CPU or memory savings. Leave trimming opt-in pending checks of repeated launches, restore latency and hardware input.

## Reproduction

Use the [isolated setup](garden-binding-2026-12-14.md#method-and-reproduction) with a staged, unpackaged shell. Select a fresh output filename when summarizing each report. Run the first command with `BREADBOARD_QA_SPARE_POLICY` unset for the three diagnostic configurations. The revised policy requires a shell built with the new pool modes.

```powershell
$env:BREADBOARD_QA_RESIDENCY='defaults'
$env:BREADBOARD_QA_RESIDENCY_SCENARIO='spares'
$env:BREADBOARD_QA_RESIDENCY_TABS='26'
$env:BREADBOARD_QA_DEFAULT_KEEP='0'
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
$env:BREADBOARD_QA_SPARE_POLICY='moderate'
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
Remove-Item Env:BREADBOARD_QA_SPARE_POLICY
node qa/electron/summarize-residency.mjs new-output.json path/to/tab-residency.json
node --test qa/electron/residency.test.mjs
```

For the revised split check, run the desktop split integration fixture with `BREADBOARD_QA_SPLIT_SPARES=1` and alternate `BREADBOARD_TRIM_SPARES` between `0` and `1`. Its save phase reports the two ready times and checks for any native fallback. The archived no-browser comparison predates the new expectation.
