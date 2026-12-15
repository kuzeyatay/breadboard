# Which graphics resources stay after switching?

14 December 2026 · Windows · Electron 43.8.10 · hardware compositing · 60 Hz at 125% · 26 tabs

**Keep the Chromium resource release experiment off.** A minute after switching, the experiment saved 9 MiB of renderer and graphics commit in the traced pair. With tracing off the experiment used 17 MiB more. The difference is small and inconsistent. Both runs retained all documents.

A [follow-up trial](tiles-2026-12-14.md) asked Chromium to prepare fewer tiles ahead of scrolling. The trial used 54 MiB more renderer and GPU commit after settling in the untraced pair.

## Where the memory went

The [traced comparison](gpu-resources-2026-12-14.json) used the same rebuilt standalone app and 26-tab population as the [30-minute comparison](rebuilt-residency-2026-12-14.md), with one minute of initial reading to keep every tab resident. All eight observations in each arm had 36 renderers and a single GPU process. After the first pass through all the tabs, the driver switched between two Gardens 50 times and checked the first click after every switch.

| Checkpoint | Control GPU process commit | Trial GPU process commit | Control shared images | Trial shared images | Control page tiles | Trial page tiles |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Loaded | 1,873 | 1,862 | 538 | 525 | 520 | 507 |
| After a minute of reading | 986 | 992 | 334 | 330 | 315 | 312 |
| After revisiting all tabs | 1,742 | 1,711 | 515 | 501 | 497 | 483 |
| After 50 switches | 1,157 | 1,125 | 394 | 381 | 374 | 361 |
| 15 seconds later | 1,112 | 1,148 | 393 | 380 | 373 | 360 |
| 60 seconds later | 1,111 | 1,097 | 393 | 380 | 373 | 360 |
| Minimized | 1,133 | 1,118 | 359 | 346 | 342 | 329 |
| Restored | 1,208 | 1,184 | 391 | 378 | 373 | 360 |

All figures are MiB. The GPU process column uses Windows private bytes, sampled before starting each trace. Chromium reports the resource sizes separately, shortly afterward. Multiple categories can describe the same allocation. Do not add these columns or subtract image sizes from Windows commit to infer driver overhead.

A minute after switching, the control held about 102 MiB of shared images attributed to Garden processes, 90 MiB to two Terminals, 72 MiB to PDF viewers, 52 MiB to sites and 31 MiB to the prepared home page. The trial retained 102, 91, 72, 35 and 35 MiB respectively. The WebGL drawing buffers accounted for approximately 2 MiB in both arms. That category excludes page tiles and other WebGL allocations. The Skia GPU resource counter fell from about 186 MiB after revisiting tabs to under 1 MiB at the settled checkpoint in the control. The page tiles stayed nearly constant from the end of switching through the next minute. A high sample immediately after loading or revisiting overstates the settled cost.

## Experiment and interaction

The option is confined to the QA launcher. Chromium's [resource provider](https://github.com/chromium/chromium/blob/main/components/viz/client/client_resource_provider.cc#L456-L482) uses the [EvictionUnlocksResources feature](https://github.com/chromium/chromium/blob/main/components/viz/common/features.cc#L373-L377) to invoke available eviction callbacks for retained resources. The runner checks the Electron command line. It cannot determine which callbacks ran. Neither the tab lifetime policy nor the rendering quality was changed.

The [untraced comparison](gpu-resources-return-2026-12-14.json) reversed run order and sampled actual shell pixels after the last memory reading. The 50 alternating first clicks per arm and all 20 measured marker checks with clicks per arm passed.

| Action | Control median / p95, ms | Trial median / p95, ms |
| --- | ---: | ---: |
| Alternating first click | 18.2 / 32.6 | 18.6 / 23.1 |
| First matching shell pixel | 28.8 / 37.7 | 27.9 / 34.3 |
| Matching pixel through verified click | 34.2 / 42.8 | 32.6 / 39.0 |

The pixel probe saw the outgoing color once in the control and zero times in the trial. It saw no unexpected colors. Capture only samples some frames. These are synthetic inputs sent to real guests. The measurements do not establish physical input parity. The untraced trial saved 17 MiB of combined commit immediately after switching and used 15 MiB more at 15 seconds and 17 MiB more at 60 seconds. It gives no reason to promote the flag.

## How to repeat

Use the [residency spec](../../qa/electron/specs/investigation/tab-residency.spec.ts) in the same disposable setup as the rebuilt comparison. Select `BREADBOARD_QA_RESIDENCY=defaults`, 26 tabs and nine keep-loaded choices. Use `BREADBOARD_QA_RESIDENCY_SCENARIO=graphics` for ownership and `graphics-return` for untimed memory checkpoints and separate click and pixel measurements. Set `BREADBOARD_QA_UNLOCK_EVICTED` to `0` for the control or `1` for the trial. Run the trial first for the traced comparison, then run the control first for the untraced pair.

```powershell
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
```

The Playwright trace is disabled in both scenarios. The graphics scenario separately uses [Electron content tracing](https://www.electronjs.org/docs/latest/api/content-tracing) and [Chromium memory dumps](https://chromium.googlesource.com/chromium/src/+/main/docs/memory-infra/memory_infra_startup_tracing.md). A 1.8-second pilot with a five-second trigger produced no detailed GPU dump. The measured tests used a 1.2-second trigger over 3.3 seconds per checkpoint. The [parser](../../qa/electron/graphics-allocations.cjs) takes the first detailed dump from the verified GPU process, counts each shared image once and reconciles the result with the parent counter. It assigns a role only when the process identity and role survive the recording. Raw trace files stay in the disposable profile. Use [the summarizer](../../qa/electron/summarize-residency.mjs) with a new output path and the control and trial reports in that order. It rejects different renderer populations, changed builds and unexpected reloads.
