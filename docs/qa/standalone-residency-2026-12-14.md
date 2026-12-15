# 26 tabs through a half-hour idle period and back

14 December 2026 · Windows · Electron 43.8.10 · 16 logical processors · standalone development build

**The completed pair used 26–29% less CPU time while reading. Renderer and graphics commit increased at all three target checkpoints.** The defaults saved four website reloads over the complete return pass. The one Garden that did reload still took 559 ms to accept the first click. Keep the existing warm set and idle timeout. Neither the 40% memory target nor consistent return parity has been demonstrated.

## CPU and memory

[The completed comparison](standalone-residency-2026-12-14.json) includes a successful control and the successful defaults retry. The [first defaults attempt](#interrupted-defaults-attempt) passed the reading checkpoints but failed the first return. It is important evidence of variability.

| Reading window | Control CPU seconds/min | Defaults CPU seconds/min | Change | Control / defaults requests |
| --- | ---: | ---: | ---: | ---: |
| Minute 5 to 10 | 26.749 | 19.048 | −28.8% | 781 / 781 |
| Minute 15 to 30 | 26.889 | 19.788 | −26.4% | 2,288 / 2,302 |

At 16 logical processors, the second interval corresponds to about 2.80% versus 2.06% of machine CPU. The observed reduction fell short of the 30% goal. The five-second minimize check at the end of each run was too short to judge sustained minimized CPU. Process membership changed in three of the 15 final control intervals and two of the corresponding default intervals.

| Checkpoint | Control renderer + GPU MiB | Defaults renderer + GPU MiB | Defaults change | Target MiB | Control / defaults renderers |
| --- | ---: | ---: | ---: | ---: | ---: |
| Minute 10 | 3,540.80 | 3,553.70 | +0.4% | — | 36 / 36 |
| Minute 15 | 2,845.50 | 2,900.83 | +1.9% | 1,707.30 | 26 / 28 |
| Minute 30 | 2,833.78 | 2,940.36 | +3.8% | 1,700.27 | 26 / 28 |
| Immediately after visiting all tabs | 4,652.31 | 4,760.25 | +2.3% | 2,791.39 | 36 / 36 |
| After 50 further switches | 4,339.27 | 4,299.58 | −0.9% | — | 36 / 36 |

The defaults retained two more loopback site renderers at minute 30. The 106.58 MiB gap included 65.02 MiB of renderer commit and 41.57 MiB of GPU process commit, with a rounding difference. Both arms still had eight Garden and one attachment renderer. The same nine protection choices were honored. Different sets of loaded documents and background activity limit attribution to particular switches.

The largest change on return was in graphics. The defaults GPU process rose from 883.26 to 1,856.44 MiB as every destination was visited. It fell back to 1,351.59 MiB after 50 more switches. Renderer commit rose from 2,057.11 to 2,903.81 MiB and then to 2,947.99 MiB. This makes graphics allocations during a series of returns and the steady cost of retained documents separate opportunities. A transient post-return peak cannot establish a leak.

| Process tree, MiB | Control commit | Defaults commit | Control private RAM | Defaults private RAM |
| --- | ---: | ---: | ---: | ---: |
| Minute 15 | 5,495.95 | 5,526.66 | 3,622.39 | 3,703.97 |
| Minute 30 | 5,482.86 | 5,437.39 | 3,604.47 | 3,669.65 |
| Immediately after visiting all tabs | 7,512.61 | 8,148.33 | 5,483.90 | 6,176.00 |
| After 50 further switches | 7,155.03 | 6,901.86 | 5,209.51 | 5,085.86 |

The highest sampled tree commits were 7,617.09 and 8,148.33 MiB. At minute 30 the separate Windows dedicated / shared GPU counters measured 135 / 141 MiB in the control and 84 / 209 MiB with defaults. After visiting every tab they measured 161 / 1,216 MiB and 96 / 1,294 MiB respectively. They are excluded from the private-byte comparison.

## Interaction

All 26 destinations passed the readiness check in each completed arm, including the nine protected ones. Twelve documents needed recreation in the control and eight with defaults. Both recreated one Garden, three PDFs and Plan. The remaining recreations were seven loopback sites in the control and three in the defaults run. The controller observed seven extra loopback requests during control revisits even though only five site renderers had disappeared by minute 30. Residency can change during the revisit pass.

| Elapsed time, ms | Samples per arm | Control p50 / p95 | Defaults p50 / p95 |
| --- | ---: | ---: | ---: |
| Garden return through first click, loaded only | 8 | 123 / 132 | 119 / 136 |
| Garden return through first click, reloaded | 1 | 852 / 852 | 559 / 559 |
| PDF readiness, all four | 4 | 850 / 3,190 | 664 / 2,018 |
| Terminal readiness | 2 | 115 / 127 | 114 / 124 |
| Plan readiness | 1 | 696 / 696 | 857 / 857 |
| Settings readiness | 1 | 120 / 120 | 210 / 210 |
| Local website readiness | 9 | 185 / 237 | 13 / 311 |
| Repeated Garden selection to shell acknowledgement | 50 | 2.7 / 5.1 | 2.6 / 4.3 |
| Repeated Garden selection through first click | 50 | 19.9 / 40.3 | 16.8 / 31.5 |

Times use nearest-rank percentiles. With fewer than 20 samples the p95 is the slowest observation. The additional 50 switches alternate two known resident Gardens without repeating the initial document identity lookup. The control and defaults both accepted all 50 first clicks. One sample per arm for Plan and Settings cannot establish a consistent regression or parity. The 5% allowance applies only to Liquid Glass. This run does not remeasure [foreground animation](glass-2026-12-13.md).

## What the two configurations change

The [standalone test](../../qa/electron/specs/investigation/tab-residency.spec.ts) opened 26 tabs in the same order under a new disposable owner each time. The nine Gardens, four local PDF attachments, two Terminals, Plan, Settings and nine loopback sites use the same setup as the [closure experiment](renderer-commit-2026-12-14.md#where-the-memory-went). Seven background Gardens, one PDF and Settings have **Never offload tab** selected. The two Terminals retain their own protections. The driver relinquished its own [Playwright focus overrides](renderer-commit-2026-12-14.md#rapid-selection-and-explicit-reopening) on all 14 unprotected, inactive non-Terminal pages. No user account, live site or physical mouse input was used.

Both arms used matching hashes of the existing 13 December standalone client, main process, preload and runtime on the same 60 Hz display with hardware composition and 125% scaling. The control explicitly rolled back the Windows commit query and status batching, Recall history and health checks and hidden Glass pausing. The defaults arm left those switches unset. Both arms include the same dashboard bundle. The indexed sidebar lookup, new reader experiments, chat preparation safeguards and later desktop guards are absent from this build. The runner includes a rollback switch for the newer query that the older build does not use.

The [analysis](../../qa/electron/summarize-residency.mjs) checks the workload, build, display, focus overrides, switch count and document identities. It sums Windows private bytes once per renderer and GPU process after checking PID membership and creation times on either side of the sample. The private working set and dedicated and shared GPU counters are separate. The first reading window begins after five minutes of warmup. The second begins five minutes after the usual idle threshold. CPU is expressed in CPU seconds per minute of elapsed time, weighted by the actual interval. Only processes present at both ends of a sample with the same creation time contribute. Short-lived work can be missed. Windows background activity and memory pressure varied. This was one control, one interrupted defaults attempt and one retry, with no randomized order.

## Interrupted defaults attempt

The [first defaults attempt](standalone-incomplete-2026-12-14.json) completed both reading windows. It recorded 10.574 and 9.365 CPU seconds per minute, 60.5% and 65.2% below the control. Renderer and graphics commit was 3,161.47 MiB at minute 15 and 3,189.66 MiB at minute 30. The GPU process alone accounted for 1,085.46 MiB at both checkpoints. The shell acknowledged the first requested return, but the readiness probe for the protected Garden timed out after 45 seconds. No return or switch passed before the test stopped. The logs did not establish the cause. The retry kept the same readiness checks and timeout. It added [failure-only state diagnostics](../../qa/electron/residency.ts) for shell selection, window visibility, the matched guest and its composer. The interrupted run remains excluded from the completed timing comparison.

## Reproduction

Use an isolated Windows desktop and the same prebuilt development artifacts for both runs. The test stops if the Windows commit reserve is reached. Launch the following from the repository root in a fresh PowerShell session. Save each run's reported path for the comparison.

```powershell
$env:BREADBOARD_QA_RESIDENCY_SCENARIO='soak'
$env:BREADBOARD_QA_RESIDENCY_TABS='26'
$env:BREADBOARD_QA_DEFAULT_KEEP='0'
foreach ($arm in 'rollback','defaults') {
  $env:BREADBOARD_QA_RESIDENCY=$arm
  node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
  if ($LASTEXITCODE -ne 0) { break }
}
```

Generate the aggregate with `node qa/electron/summarize-residency.mjs <new-output.json> <control-report> <defaults-report>`. Preserve any failed attempts separately. The comparison rejects incomplete runs. An acknowledgement from the tab strip does not imply the destination is ready. A Garden must expose an editable, hydrated composer and accept a trusted click. PDF readiness here checks for a page-one canvas with nonzero width. The test does not measure rendered text, annotation readiness, visible pixels or physical Windows pointer routing.
