# 26 tabs through reading, idle unloading and minimization

14 December 2026 · Windows · Electron 43.8.10 · 16 logical processors · 60 Hz at 125% · hardware compositing

**The defaults used 18% less CPU time across the idle threshold and 25% less while minimized. Renderer and GPU commit stayed within 2 MiB of the control after idle.** Keep the current idle policy. The 40% cut remains open and the slower end of repeated click times increased.

The [aggregate results](quiet-residency-2026-12-14.json) cover one matched pair on the same standalone build, control first. The client bundle predates the 14 December dashboard changes. This compares the rollback flags with the defaults in that build. The [30-minute run](standalone-residency-2026-12-14.md) is a separate pair with a different schedule. Neither comparison measures the installed app on a real account.

## CPU

| Five-minute interval | Control CPU seconds/min | Defaults CPU seconds/min | Reduction | Requests, control / defaults |
| --- | ---: | ---: | ---: | ---: |
| Reading after warmup | 23.126 | 21.760 | 5.9% | 779 / 796 |
| Reading across idle unloading | 23.586 | 19.345 | 18.0% | 763 / 807 |
| Minimized after all returns | 17.696 | 13.256 | 25.1% | 786 / 787 |

The minimized interval used about 1.84% versus 1.38% of machine CPU. CPU covers processes present at consecutive samples with the same creation time. Short-lived work can escape this counter. The three windows had 0, 2 and 1 minutes with process changes in the control and 2, 4 and 2 in the defaults. Neither arm made requests to the synthetic websites during these windows. An unrelated build and file staging ran during the comparison. More matched trials would be needed to separate scheduling and background load from the small differences.

## Memory

All figures are MiB. Commit is Windows private bytes and RAM is private working set. The process tree includes services and other descendants. Each row gives control / defaults.

| Checkpoint | Renderers per arm | Renderer + GPU commit | Whole tree commit | Whole tree RAM |
| --- | ---: | ---: | ---: | ---: |
| After warmup and five minutes of reading | 36 | 3,557 / 3,642 | 6,097 / 6,148 | 4,233 / 4,211 |
| After five more minutes of reading | 27 | 2,919 / 2,920 | 5,580 / 5,546 | 3,771 / 3,602 |
| After visiting all tabs | 36 | 4,658 / 4,725 | 7,399 / 8,343 | 5,475 / 6,190 |
| After 50 more switches | 36 | 4,188 / 4,221 | 6,918 / 7,074 | 5,043 / 5,105 |
| After five minutes minimized | 36 | 3,919 / 3,952 | 6,526 / 6,807 | 4,692 / 4,639 |
| After restore | 36 | 3,988 / 4,038 | 6,596 / 6,792 | 4,730 / 4,645 |

At the idle checkpoint renderer commit increased by 47 MiB while GPU commit fell by 46 MiB. Total commit fell 0.61% and private RAM fell 4.47%. Just after the return pass, processes outside the classified Electron roles numbered 24 versus 29 and accounted for about 875 MiB of the difference. Their counts had converged by minimization. The measurements do not identify those extra processes. Minimized tree commit remained 4.31% higher.

## Interaction

The [runner](../../qa/electron/specs/investigation/tab-residency.spec.ts) opened the same 26 destinations, protected nine from unloading and kept both Terminals. It warmed up for five minutes, released the 14 background focus overrides and checked that none was capturing. The ten minutes of reading preceded a return pass, 50 alternating switches, a five-minute minimize and restore of the same window and a verified composer click. Both arms reloaded the same ten destinations, including one Garden, three PDFs, Plan and five websites.

| Event | Control median / p95, ms | Defaults median / p95, ms |
| --- | ---: | ---: |
| Repeated presentation | 2.8 / 5.1 | 2.5 / 3.9 |
| Repeated first click | 18.2 / 24.1 | 14.6 / 30.0 |
| Garden return through first click | 123 / 646 | 124 / 539 |
| PDF ready | 834 / 1,925 | 720 / 1,151 |

All 100 repeated first clicks succeeded. The single click after window restore took 82.6 versus 79.8 ms. For the nine Gardens and four PDFs, the p95 is the slowest sample. The tests use automated input in isolated profiles. They do not establish physical input parity or visible frame quality.

To repeat, select the same prebuilt desktop shell and standalone client for both runs. Set `BREADBOARD_QA_RESIDENCY_SCENARIO=quiet`, `BREADBOARD_QA_RESIDENCY_TABS=26` and `BREADBOARD_QA_DEFAULT_KEEP=0`. Run with `BREADBOARD_QA_RESIDENCY=rollback` and then `defaults`.

```powershell
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
```

Pass a new output file and the two reported JSON paths in run order to [the summarizer](../../qa/electron/summarize-residency.mjs). It checks build identity, timing continuity, coverage, pinned destinations, focus checks and the restore click before calculating the differences.
