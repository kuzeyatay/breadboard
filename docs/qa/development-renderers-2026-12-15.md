# Breadboard development app with 26 tabs

15 December 2026 · Windows · Electron 43.8.10 · 16 logical processors · 60 Hz at 125%

**Color correction after the original run.** The 26-tab figures below predate the change to full-color CSS textures. Memory Saver now passes `--disable-rgba-4444-textures` alongside the original three switches. The earlier canvas check missed the grid pattern and color banding on CSS surfaces. The 26-tab memory savings with full-color textures have yet to be measured.

**Memory Saver is on by default.** The [matched development runs](development-renderers-2026-12-15.json) saved **34.6% of renderer and graphics commit after returning to all tabs** and **24.4% after 30 minutes idle**. While all pages stayed loaded, the first ten one-minute readings showed a median reduction of 29.2% with a range of 29.1–30.3%. First-click p95 more than doubled and CPU time rose. A [moderate setting](development-twelve-2026-12-15.json) recovered some responsiveness and remains a test configuration. Ordinary placement is available by turning Memory Saver off.

| Same build and 26-tab workload | Ordinary | Moderate | Memory saver |
| --- | ---: | ---: | ---: |
| Renderer and graphics saving at minute 15 | Reference | 9.5% | 24.2% |
| At minute 30 | Reference | 10.0% | 24.4% |
| After all 26 returns | Reference | 27.9% | 34.6% |
| After 50 switches | Reference | 26.9% | 36.3% |
| First click median / p95, ms | 22.1 / 30.0 | 24.5 / 47.2 | 32.7 / 62.0 |
| First matching pixel p95, ms | 35.0 | 41.3 | 68.0 |
| Website reloads out of nine | 4 | 3 | 8 |
| Idle CPU seconds per minute | 18.06 | 19.83 | 20.06 |

The moderate setting requests 12 renderers and the same low-memory device policy, leaving the JavaScript heap policy alone. It ran after the stronger trial using the same baseline. It had 16 renderers with all pages open, 15 at minute 30 and 18 on return. All protected documents, 50 clicks and 20 pixel probes passed. The trial had one extra asset error near shutdown. The stronger setting saved more renderer and graphics memory at every listed checkpoint. The ordinary setting had the fastest first click and lowest CPU use. Each configuration ran once. Chromium's process assignments and the timing of service startup and shutdown can vary across launches.

## Memory

All figures are Windows private bytes in MiB unless labelled otherwise. The percentage column compares renderer and graphics processes combined. The last two columns include the entire measured process tree. Private RAM is the private working set. GPU memory counters can overlap commit and are excluded from the sum.

| Checkpoint | Ordinary | Memory saver | Reduction | Tree commit, ordinary / saver | Tree private RAM, ordinary / saver |
| --- | ---: | ---: | ---: | ---: | ---: |
| Immediately after loading | 5,160 | 2,978 | 42.3% | 8,257 / 5,645 | 6,341 / 4,037 |
| 1 minute | 3,514 | 2,448 | 30.3% | 6,058 / 4,950 | 4,210 / 3,299 |
| 10 minutes | 3,475 | 2,462 | 29.1% | 6,006 / 4,965 | 4,111 / 3,183 |
| 15 minutes | 2,812 | 2,132 | 24.2% | 5,469 / 4,757 | 3,625 / 2,974 |
| 30 minutes | 2,830 | 2,139 | 24.4% | 5,329 / 4,612 | 3,552 / 2,891 |
| Revisited all 26 | 4,732 | 3,093 | 34.6% | 8,157 / 6,456 | 6,098 / 4,581 |
| 50 switches | 4,204 | 2,677 | 36.3% | 6,892 / 5,327 | 4,975 / 3,523 |
| Restored window | 4,214 | 2,901 | 31.2% | 7,069 / 5,553 | 5,085 / 3,745 |

At minute 30, renderer commit fell by 706 MiB and graphics commit increased by 15 MiB. A further 158 MiB would be needed to reach 30% at that point. On return, renderers saved 1,101 MiB and graphics saved 537 MiB. Total process tree commit fell 20.8% after revisits and 13.5% at minute 30. These numbers do not predict the size of a personal session with different websites, accounts or services.

Chromium treated the requested limit of six as a preference. There were 36 / 13 renderers before idle, 27 / 11 at minute 30 and 36 / 14 after returning. One group contained two Gardens, a PDF, dictation, voice and a prepared Terminal. A renderer failure could affect several pages. The runner verified that website and internal app partitions stayed separate.

## Input and CPU

| Measurement | Ordinary | Memory saver |
| --- | ---: | ---: |
| First trusted Garden click, median / p95, ms | 22.1 / 30.0 | 32.7 / 62.0 |
| First matching pixel p95, ms | 35.0 | 68.0 |
| Through matching pixel and click p95, ms | 45.6 | 76.1 |
| Outgoing / unexpected pixel samples | 2 / 0 | 0 / 0 |
| Website click after returning, median / slowest, ms | 34 / 291 | 192 / 335 |
| Slowest PDF return, ms | 1,688 | 1,649 |
| Slowest Terminal return, ms | 253 | 333 |
| Whole-tree CPU seconds per minute, minutes 5–10 | 18.83 | 20.63 |
| Whole-tree CPU seconds per minute, minutes 15–30 | 18.06 | 20.06 |
| Whole-tree CPU seconds over 50 switches | 18.22 | 27.27 |

Every repeated click and each of the 20 separate pixel probes succeeded. The 62 ms p95 was 2.07 times the 30 ms control. The original 40% condition for doubling first-click p95 was missed at all three checkpoints. The 11.1% increase in idle CPU corresponds to about 1.88% to 2.09% of total machine capacity. Sampling matches processes by identity between checkpoints, so short-lived processes can escape the CPU measurement.

The same idle policy was active in both launches. At minute 30, five / three of the nine local websites were still resident. By each site's turn in the revisit sequence, four / eight had reloaded. In both runs one Garden, three PDFs and Plan also reloaded. All nine protected tabs survived. All nine site buttons received their first click. The runner verified 26 live document identities again after switching and the pixel probes.

## Liquid Glass

The [hardware presentation test](glass-renderers-2026-12-15.json) passed the 5% motion allowance with the same three switches. Five matched pairs ran both themes with alternating launch order and fresh profiles on AC power. Each launch had its own warmup. The [test](renderer-soak-2026-12-15.md#liquid-glass) uses a Terminal guest and the production glass renderer. It measures the 60 Hz display independently of the 26-tab workload. Higher refresh rates and physical input remain untested here.

| Median over five pairs | Dark ordinary | Dark saver | Light ordinary | Light saver |
| --- | ---: | ---: | ---: | ---: |
| Presented FPS | 59.891 | 59.894 | 59.893 | 59.889 |
| Frame p95, ms | 17.124 | 17.151 | 17.141 | 17.130 |
| Frame p99, ms | 17.278 | 17.312 | 17.344 | 17.341 |
| Input to presentation p95, ms | 33.108 | 33.104 | 33.124 | 33.112 |
| Missed refreshes, % | 0 | 0 | 0 | 0 |

Both settings kept hardware WebGL and compositing, matched buffer dimensions and all 256 values in each color channel of the test canvas. All 20 test samples recorded zero hidden scans, draws or uploads and resumed on return. The median paired GPU commit difference in this fixture was 93 MiB lower in dark mode and 82 MiB lower in light mode. These savings are separate from the desktop results above.

The [updated color test](../../dashboard/scripts/glass/record.mjs) also checks ordinary CSS tiles. In the original configuration the maximum channel error was 8 on CSS and 0 on canvas. With full-color textures both errors fell to 0. Five new matched pairs per theme measured 59.888 FPS in dark mode with either setting and 59.888 FPS off versus 59.887 FPS on in light mode. The [Terminal test](../../dashboard/tests/terminal-glass-motion-ui.test.mjs) checks the first frame over a saved wallpaper and measures the ring itself inside a light glass panel before playback.

## Scope and reproduction

Follow the [development app instructions](renderer-soak-2026-12-15.md#development-app) using `limit-control` and `limit-six-small-heap-low-end`. The control ran first. Both launched the checkout's branded `desktop/.dev-electron/current/Breadboard.exe` with the same rebuilt desktop and [existing development dashboard](standalone-chunks-2026-12-15.md#repository-development-dashboard). Tests checked the running program, executable, launch mode, isolated profile, matched build hashes, hardware compositing, rasterization, WebGL and 25 background focus checks. The [staged comparison](renderer-soak-2026-12-15.md#result-on-the-rebuilt-qa-dashboard) has different build hashes and is reported separately.

Each used the critical QA service profile, fresh local data, nine Gardens, four local PDF readers, two Terminals, Plan, Settings and nine local sites. Both runs logged ten unavailable video transcription requests, two unauthorized startup responses and three missing resources. Neither reported recommendation or agency endpoint errors. These measurements cover generated input on the ordinary development executable. They exclude personal data, external network latency, physical pointer timing and the installed package.

The [moderate hardware test](glass-twelve-2026-12-15.json) also passed. Over five pairs at 60 Hz the moderate setting delivered median rates of 59.886 FPS in dark mode and 59.891 FPS in light mode.

## Settings and startup verification

The [Memory Saver switch](../../dashboard/src/app/profile/memory-saver-panel.tsx) appears below the desktop actions at the top of Settings. The saved choice takes effect after a full restart. Reversing the change cancels the restart reminder. Turning it off restores ordinary renderer placement. It does not change idle timeouts, protections or Glass rendering settings.

The [development launcher](../../desktop/scripts/dev.mjs) reads the [local preference](../../desktop/src/main/memory-saver.ts) before spawning Electron. Direct executable launches can start once more with the required switches before opening a window. An explicit Chromium policy is preserved. The app writes a boolean to `memory-saver.json` in the Electron profile. The main process accepts changes only from its own dashboard main frames.

An initial attempt to apply the flags inside the running Electron process reported the right switches but still started 36 renderers. Passing the switches at process creation fixed it. A fresh-profile check of the rebuilt development app observed the default enabled, **14 actual renderers with 26 open tabs**, 26 successful returns and 50 successful first clicks. This short verification used the existing standalone dashboard. The [Settings test](../../dashboard/tests/memory-saver-ui.test.mjs) separately exercised the new React panel, production preload and preference handler over three isolated Electron launches, including keyboard activation, reload, cancellation and both restart directions. The [desktop tests](../../desktop/tests/memory-saver.test.ts) cover write failures, validation, profile separation and launch arguments. The full standalone dashboard and packaged installer were not rebuilt for this UI check.
