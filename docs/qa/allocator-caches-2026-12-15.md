# Chromium native memory caches · 15 December 2026

**Keep both cache overrides off.** Each saved about 35 MiB of renderer and graphics commit a minute after switching, roughly 1% in this workload. The [smaller ring](allocator-spans-2026-12-15.json) used 80 MiB more while reading, 13 MiB more after revisits and 3.45 additional CPU seconds in the reading minute. The [smaller thread cache](allocator-thread-2026-12-15.json) saved 171 MiB immediately after loading. That advantage fell to 39 MiB during reading and 10 MiB after revisits. At that point the renderer processes saved 45 MiB while the GPU process used 35 MiB more.

Both trials had lower first-click p95 in the 50 consecutive switches. The separate first visit back to each of the nine Gardens had a p95 of 187 ms with the smaller thread cache versus 181 ms in the control. This is a small sample. It cannot establish an improvement or rule out a regression. The smaller thread cache still needed another 1,635 MiB at the revisit checkpoint to reach 40%.

All three runs kept the original 26 pages, 25 secondary guest dimensions and nine nonzero site scroll positions through restoration. There were 36 renderers and one GPU process. The table counts each process's private bytes once and excludes separate video memory counters. CPU covers the full process tree. Each run saw nine unavailable transcription responses, two unauthenticated voice responses and two or three missing favicons. The monitored recommendations and agency endpoints passed.

| Windows private commit, MiB | Default | Smaller ring | Smaller thread cache |
| --- | ---: | ---: | ---: |
| Loaded | 4,648 | 4,565 | 4,477 |
| Reading | 3,227 | 3,307 | 3,188 |
| All tabs revisited | 4,111 | 4,124 | 4,101 |
| After 50 switches | 3,701 | 3,719 | 3,686 |
| 60 seconds later | 3,555 | 3,520 | 3,520 |
| Of which renderers | 2,454 | 2,442 | 2,421 |
| Of which GPU process | 1,101 | 1,078 | 1,099 |
| Minimized | 3,559 | 3,546 | 3,545 |
| Restored | 3,709 | 3,682 | 3,671 |

| Interaction or CPU measurement | Default | Smaller ring | Smaller thread cache |
| --- | ---: | ---: | ---: |
| First click p50 / p95 / max, ms | 22.6 / 31.1 / 125.1 | 21.6 / 27.5 / 116.5 | 22.5 / 28.8 / 121.3 |
| First correct pixel p95, ms | 59.4 | 41.1 | 44.5 |
| Through marker click p95, ms | 67.1 | 55.1 | 53.2 |
| Outgoing / unexpected samples | 1 / 0 | 1 / 0 | 1 / 0 |
| Garden revisit through click p95, ms | 181 | 136 | 187 |
| Slower of two Terminal returns, ms | 231 | 121 | 217 |
| Reading CPU seconds per minute | 23.22 | 26.672 | 22.845 |
| CPU seconds over 50 switches | 17.047 | 16.453 | 16.828 |

## What the tests change

Chromium uses PartitionAlloc for native memory. A cache can avoid allocation work by keeping memory available for similar allocations. These experiments ask how much committed memory two optional cache increases might cost in this workload.

- The [empty slot span ring](https://github.com/chromium/chromium/blob/main/base/allocator/partition_alloc_support.cc#L1371-L1379) lets the allocator hold empty groups of slots for reuse. The `spans` trial disables the larger ring.
- [Renderer thread caches](https://github.com/chromium/chromium/blob/main/base/allocator/partition_alloc_support.cc#L1435-L1450) can keep larger objects for reuse on the same thread. The `thread` trial disables the increase in the largest cached size.

The [upstream defaults](https://github.com/chromium/chromium/blob/main/base/allocator/partition_alloc_features.cc#L84-L95) enable both increases on Windows. The Electron 43.8.10 executable contains both names. The [test driver](../../qa/electron/specs/investigation/tab-residency.spec.ts) accepts only the [two predefined cache experiments](../../qa/electron/renderer-policy.cjs). It checks that the browser command line contains the expected overrides and no conflicting enable for either option. This verifies the requested configuration. It cannot establish the effective allocator code path inside every Electron process or the size of any individual cache. Neither experiment changes allocator safety settings.

## Method and reproduction

Repeat the [26-tab guest test](guest-layout-2026-12-15.md#method) with the same staged shell and [repaired standalone dashboard](tab-events-2026-12-15.md#a-missing-server-module) in all three launches. Keep normal process placement, the shared tab subscription, `BREADBOARD_QA_GUEST_LAYOUT=control` and `BREADBOARD_QA_BROADCASTS=0`. Set `BREADBOARD_QA_ALLOCATOR_CACHE` to `default`, `spans`, then `thread` in separate disposable profiles. Pass the default report first in each comparison. The [summarizer](../../qa/electron/summarize-residency.mjs) checks the switches, role groups, prepared guests, hidden counts, original documents and hardware graphics. It reports the additional bytes needed to reach 40% at each checkpoint before display rounding.

Both comparisons use the same default launch. Each configuration ran once. Each run included nine explicit keep-loaded tabs, 50 synthetic Garden clicks and 20 separate pixel checks on the 60 Hz display at 125% scaling. These short comparisons cannot qualify a policy for the 2× click allowance. The 15- and 30-minute checkpoints, physical clicks, state recovery and Liquid Glass frame timing require separate verification.
