# Smaller JavaScript heaps in 26 loaded tabs

14 December 2026 · Windows · Electron 43.8.10 · hardware compositing · 60 Hz at 125%

**Keep the smaller heap setting off.** It saved 106 MiB of renderer and graphics commit a minute after switching in the untraced comparison. First-click p95 rose 7.5 ms and the first correct pixel took 7.6 ms longer at p95. This setting remains confined to QA. The [30-minute comparison](rebuilt-residency-2026-12-14.md) is still the evidence for the current defaults.

## What stays in each renderer

The [traced measurements](renderer-heap-2026-12-14.json) cover the [rebuilt dashboard](rebuilt-residency-2026-12-14.md) with 26 resident tabs, including nine protected tabs. The control ran first. All 36 renderers and the GPU process stayed present at the eight checkpoints. The driver verified that the documents survived the 26 revisits. Memory values are MiB.

| After one minute of reading | Processes | Windows private commit, control / trial | Main V8 heap, control / trial | Occupied main heap, control / trial |
| --- | ---: | ---: | ---: | ---: |
| Gardens | 9 | 823 / 778 | 140 / 131 | 128 / 123 |
| PDFs | 4 | 447 / 438 | 58 / 58 | 54 / 53 |
| Local sites | 9 | 269 / 264 | 24 / 23 | 16 / 14 |
| Terminals | 2 | 225 / 206 | 38 / 38 | 35 / 35 |
| Shell and spares | 5 | 171 / 160 | 16 / 14 | 11 / 9 |
| Prepared home | 1 | 111 / 104 | 19 / 19 | 18 / 18 |
| All renderers, including helpers | 36 | 2,400 / 2,293 | 339 / 326 | 300 / 290 |

After reading, the control had about 39 MiB of space between main heap size and occupied objects across all renderers. A minute after switching it had 93 MiB. The smaller heap brought that second gap down to 69 MiB. These differences describe V8's allocator. They cannot establish how many bytes Windows would release. The Garden processes also reported 249 MiB in malloc, 168 MiB in PartitionAlloc and 123 MiB in Blink's garbage-collected heap after reading in the control. These counters have overlapping ownership and must not be added together. The main heap excludes worker heaps.

The trial passed `--js-flags=--optimize-for-size` through the [Electron launcher](https://www.electronjs.org/docs/latest/api/command-line-switches#--js-flagsflags). [V8 defines this option](https://github.com/v8/v8/blob/main/src/flags/flag-definitions.h#L1758-L1762) to favor smaller memory use and to limit semi-space growth. Across all renderers the observed new-space size fell from 186 to 50 MiB on load and from 76 to 29 MiB a minute after switching. The option applies to JavaScript throughout the app, including sites.

| Traced checkpoint | Renderer commit, control / trial | GPU commit, control / trial | Combined saving |
| --- | ---: | ---: | ---: |
| Loaded | 2,824 / 2,558 | 1,792 / 1,862 | 197 |
| After a minute of reading | 2,400 / 2,293 | 960 / 1,105 | −38 |
| Revisited all tabs | 2,553 / 2,454 | 1,663 / 1,860 | −98 |
| After 50 switches | 2,533 / 2,428 | 1,144 / 1,136 | 114 |
| 15 seconds later | 2,560 / 2,448 | 1,109 / 1,093 | 127 |
| 60 seconds later | 2,549 / 2,442 | 1,108 / 1,093 | 122 |
| Minimized | 2,570 / 2,464 | 1,128 / 1,101 | 134 |
| Restored | 2,542 / 2,449 | 1,204 / 1,185 | 112 |

Reading CPU rose from 23.960 to 28.739 CPU seconds per minute. Of the 4.779 additional seconds, 2.876 were outside the named Electron roles. Process membership was stable over the measured interval. One minute cannot establish a lasting CPU change. The trial's settling period after switching overlapped a separate unsuccessful browser test launch. The untraced pair below ran separately.

## Untraced tab returns

The [timing comparison](renderer-heap-return-2026-12-14.json) reversed order and used fresh profiles. Both completed 26 revisits, 50 alternating switches with verified first clicks and 20 separate compositor checks with clicks. Neither arm had a reload or an incorrect color sample. The pixel probe checks the guest through the shell. Synthetic input reaches a real composer. This does not establish real pointer parity or measure animation FPS.

| Action | Samples per arm | Control median / p95, ms | Trial median / p95, ms |
| --- | ---: | ---: | ---: |
| Alternating tab presentation | 50 | 2.9 / 4.7 | 3.0 / 4.5 |
| Alternating first click | 50 | 17.7 / 24.9 | 18.8 / 32.4 |
| First matching shell pixel | 20 | 30.1 / 37.3 | 29.8 / 44.9 |
| Matching pixel through verified click | 20 | 36.6 / 41.2 | 34.0 / 48.5 |
| First click on each returning Garden | 9 | 126 / 140 | 124 / 171 |

Combined renderer and GPU commit fell from 3,370 to 3,248 MiB after a minute of reading, from 3,815 to 3,626 MiB immediately after switching and from 3,599 to 3,493 MiB another minute later. This last saving was 2.9%. Renderers accounted for a 114 MiB reduction while the GPU process grew by 8 MiB. Total commit fell from 6,429 to 6,339 MiB, and private RAM fell from 4,519 to 4,397 MiB. Reading CPU rose from 25.100 to 26.706 CPU seconds per minute, or 6.4%. This pair provides insufficient evidence for promotion. A separate Glass test would be needed if switching improved enough to reconsider the setting.

## Method and reproduction

Use the [residency runner](../../qa/electron/specs/investigation/tab-residency.spec.ts) in the same disposable setup as the rebuilt comparison. Select `BREADBOARD_QA_RESIDENCY=defaults`, 26 tabs, nine keep-loaded choices and leave `BREADBOARD_QA_UNLOCK_EVICTED` unset. Set `BREADBOARD_QA_RENDERER_SIZE` to `0` for the control or `1` for the trial. Use `BREADBOARD_QA_RESIDENCY_SCENARIO=graphics` for allocator measurements, then `graphics-return` in reverse order for timing.

```powershell
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
```

The runner samples Windows private bytes immediately before each recording and checks the renderer and GPU process identities across it. The [parser](../../qa/electron/graphics-allocations.cjs) matches all renderer trees to the first detailed GPU dump by ID. One trial stopped at the first checkpoint when Chromium attached a separate global allocation tree to a renderer. That partial run was excluded. The parser now skips global-only trees and rejects missing or duplicate process trees. The [summarizer](../../qa/electron/summarize-residency.mjs) verifies the role counts and total private bytes. Give it a fresh output path and the control and trial reports in that order. Raw traces remain in the disposable profile.
