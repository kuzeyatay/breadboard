# Rebuilt dashboard with 26 tabs

14 December 2026 · Windows · Electron 43.8.10 · 16 logical processors · 60 Hz at 125% · hardware compositing

**The defaults used 124 MiB less total commit after 30 minutes. Only 24 MiB of that difference came from renderers and graphics, and the saving disappeared on return.** The defaults also reloaded two more websites. Leave the warm set and idle timeout unchanged. The 40% memory target remains open.

## Matched comparison

The [aggregate measurements](rebuilt-residency-2026-12-14.json) compare rollback flags and defaults on the same rebuilt dashboard and desktop shell. The pair took approximately 62 minutes. Both arms completed all 26 revisits, 50 further switches with verified first clicks, minimization and restore. The control ran first. All memory values below are MiB. Commit means Windows private bytes and RAM means private working set.

| Checkpoint | Renderer count, control / defaults | Renderer + GPU commit | Change | Whole tree commit | Whole tree RAM |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10 minutes | 36 / 36 | 3,464 / 3,454 | −0.3% | 6,277 / 6,263 | 4,255 / 4,282 |
| 15 minutes | 28 / 26 | 2,769 / 2,705 | −2.3% | 5,699 / 5,623 | 3,760 / 3,732 |
| 30 minutes | 28 / 26 | 2,754 / 2,731 | −0.9% | 5,306 / 5,181 | 3,489 / 3,426 |
| After revisiting all tabs | 35 / 36 | 4,599 / 4,632 | +0.7% | 8,006 / 8,120 | 5,915 / 6,026 |
| After 50 more switches | 36 / 36 | 3,844 / 4,045 | +5.2% | 6,384 / 6,589 | 4,506 / 4,710 |
| After restore | 36 / 36 | 3,930 / 3,907 | −0.6% | 6,685 / 6,448 | 4,689 / 4,553 |

At minute 30 the defaults reduced total commit by 2.34% and RAM by 1.83%. Renderers used 1,807 versus 1,837 MiB. The GPU process used 924 versus 918 MiB. Six loopback website renderers remained loaded in the control and four in the defaults. They accounted for 163 versus 116 MiB. The difference in website residency alone exceeds the combined saving. The 40% target here is 1,653 MiB, another 1,078 MiB below the defaults.

After the 50 further switches, the GPU process accounted for 163 MiB of the 202 MiB increase. Both arms brought 36 renderers back. After the subsequent short minimize and restore the difference changed direction again. These snapshots are sensitive to when the compositor releases memory. They cannot establish a leak or a lasting cut. A longer [minimized comparison](quiet-residency-2026-12-14.md) used the earlier dashboard.

### First-click allowance rechecked on 15 December

The [exact Windows byte counts](rebuilt-target-2026-12-15.json) come from reprocessing the same two raw reports. The build hashes, population, display, click distribution and every published checkpoint time and rounded commit value match the original comparison. This pair predates the shared tab listener and the later Garden focus changes.

| Checkpoint | Combined saving | Additional saving needed to reach 40% |
| --- | ---: | ---: |
| 15 minutes | 2.296% | 1,043.93 MiB |
| 30 minutes | 0.855% | 1,078.23 MiB |
| All tabs revisited | −0.698% | 1,871.87 MiB |

First-click p95 rose from 34.9 to 37.2 ms across 50 synthetic clicks per launch. None of the three checkpoints qualified for the higher latency allowance. The [summarizer](../../qa/electron/summarize-residency.mjs) now computes how many bytes remain above 60% of the control at each checkpoint. It evaluates eligibility in whole bytes so a rounded 40% value cannot enable the allowance.

## CPU and tab returns

| Reading interval | Control CPU seconds/min | Defaults CPU seconds/min | Reduction | Requests per arm |
| --- | ---: | ---: | ---: | ---: |
| Minutes 5–10 | 23.883 | 21.304 | 10.8% | 779 |
| Minutes 15–30 | 21.606 | 17.754 | 17.8% | 2,287 |

The later interval corresponds to about 2.25% versus 1.85% of machine CPU. The defaults spent 5.50 CPU seconds/min in Gardens and 5.43 in the GPU process. Together those two groups accounted for 62% of measured CPU. Most of the observed reduction was outside the named Electron roles. Process membership changed in 14 of the 15 final control intervals and four defaults intervals. The sampler counts processes present at consecutive readings with matching creation times. It can miss short-lived work, so use these figures as estimates.

| Action | Control median / p95, ms | Defaults median / p95, ms |
| --- | ---: | ---: |
| Repeated tab presentation | 2.9 / 4.3 | 2.8 / 3.9 |
| Repeated first click | 17.2 / 34.9 | 17.5 / 37.2 |
| Eight resident Gardens, first click | 124 / 138 | 126 / 137 |
| One reloaded Garden, first click | 629 | 625 |
| Four PDF destinations ready | 570 / 649 | 573 / 661 |
| Nine websites ready | 21 / 802 | 123 / 202 |

The control reloaded eight destinations and the defaults reloaded ten. Both reloaded one Garden, three PDFs and Plan. The websites accounted for the remaining three and five returns. No protected destination reloaded. Presentation improved slightly, while the repeated first-click median and p95 rose. One pair cannot establish a general slowdown or guarantee parity. Input was automated. The [Liquid Glass tests](graphics-depth-2026-12-14.md) separately measured actual presentations and pixel continuity.

## What changed across builds

The earlier [standalone defaults](standalone-residency-2026-12-14.md) used 2,940 MiB in renderers and graphics at 30 minutes. This build used 2,731 MiB, 7.1% lower. At 10 minutes with all 36 renderers present, the corresponding change was 3,554 to 3,454 MiB, 2.8% lower. After 50 switches it was 4,300 to 4,045 MiB, 5.9% lower. The earlier and later sessions used different dashboards, shells, storage locations and process populations. Treat those figures as observations across builds. They do not isolate the effect of the new source changes. The two percentages from the matched and historical comparisons cannot be added.

## Scope and exclusions

The [runner](../../qa/electron/specs/investigation/tab-residency.spec.ts) used fresh local accounts, nine private Gardens, four 64-page PDFs, two Terminals, Plan, Settings and nine loopback sites. Nine tabs were protected and the runner released 14 background focus overrides in both arms. Both used the same staged standalone bundle, native runtime and unpackaged shell. The rollback arm disabled the fast commit query, batched runtime status, indexed Recall reads, shared Recall health requests, indexed Garden sidebar lookup, hidden Glass pausing and omission of WebGL depth buffers. Bundle changes without flags, including preview and history memory fixes, ran in both arms.

The standalone build passed Next.js compilation, TypeScript, all 52 static pages, LiveKit inference and native image-library checks. The QA copy used a separate drive and the installed Voicebox interpreter with automatic installation disabled. Both measured profiles had successful Voicebox status checks, hardware compositing and zero recommendation or agency catalog server errors. Both logged the same ten Garden HTTP 503 responses and one HTTP 500 for the crumbs route. The latter was missing the same generated server chunk in the previous standalone bundle. This is a limited workload with optional integrations disabled. It cannot certify full-service or installed-app parity.

Excluded trials included a missing scenario file, an early smoke run reporting software compositing, and a control missing service inputs that caused repeated recommendation and agency failures. The harness now verifies service inputs before launch, checks the GPU after startup and on return, and keeps synchronous QA logs on the host drive. A fresh smoke test and both measured runs passed after restaging. No installed user profile was changed.

To repeat, use the same validated standalone scratch root and shell for both arms. Select `BREADBOARD_QA_RESIDENCY_SCENARIO=soak`, `BREADBOARD_QA_RESIDENCY_TABS=26` and `BREADBOARD_QA_DEFAULT_KEEP=0`. Set `BREADBOARD_QA_RESIDENCY` to `rollback` and then `defaults`, running the command once per setting.

```powershell
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
```

Pass a new output file and the two reported JSON paths to [the summarizer](../../qa/electron/summarize-residency.mjs), in control then defaults order.
