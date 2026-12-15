# Sharing renderer processes with 26 live tabs

14 December 2026 · Windows · Electron 43.8.10 · hardware compositing · 60 Hz at 125%

**Keep global process sharing disabled.** The [matched comparison](renderer-sharing-2026-12-14.json) cut renderer count from 36 to 7, but combined renderer and graphics commit fell only 26.7% a minute after switching. First-click p95 rose from 25.4 to 70.5 ms. Even if the memory reduction had reached 40%, the 2× limit for this pair would have been 50.8 ms.

The [process reuse follow-up](renderer-pressure-2026-12-14.md#process-reuse-with-26-live-tabs) tested a limit of 12 alone and combined Chromium’s low-memory device policy with limits of 12 and 6 or one process per site. It tracked blank browser guests separately and verified all 26 original documents after the final pixel probe.

## Private commitment

| Checkpoint | Renderer MiB, control / trial | GPU MiB, control / trial | Combined MiB, control / trial | Reduction |
| --- | ---: | ---: | ---: | ---: |
| After a minute of reading | 2,345 / 1,295 | 1,093 / 1,380 | 3,438 / 2,675 | 22.2% |
| Revisited all 26 tabs | 2,493 / 1,381 | 1,771 / 2,054 | 4,264 / 3,435 | 19.4% |
| After 50 more switches | 2,532 / 1,382 | 1,299 / 1,479 | 3,832 / 2,861 | 25.3% |
| 60 seconds later | 2,484 / 1,300 | 1,097 / 1,326 | 3,582 / 2,626 | 26.7% |
| Restored | 2,474 / 1,315 | 1,208 / 1,402 | 3,681 / 2,717 | 26.2% |

A minute after switching, the renderer processes alone used 47.7% less. The GPU process grew by 228 MiB. The combined result remained 477 MiB above the 40% target. The whole tree fell from 6,439 to 5,445 MiB of commit and from 4,502 to 3,816 MiB of private RAM. Dedicated GPU memory measured 115 / 111 MiB and shared GPU memory measured 663 / 890 MiB. These GPU counters are reported separately to avoid double counting.

## Input and ownership

| Action | Samples per arm | Control median / p95, ms | Trial median / p95, ms |
| --- | ---: | ---: | ---: |
| Shell acknowledgement | 50 | 2.8 / 3.8 | 31.9 / 45.1 |
| First verified composer click | 50 | 18.2 / 25.4 | 39.2 / 70.5 |
| First correct shell pixel | 20 | 30.0 / 35.9 | 72.7 / 84.8 |
| Correct pixel through click | 20 | 34.3 / 40.0 | 76.9 / 90.4 |

Both arms retained all documents and all clicks succeeded. The shell acknowledgement already showed substantial delay. The pixel probe found no outgoing or unexpected colors. The driver used synthetic inputs. This test did not measure physical input, Liquid Glass FPS, actual crash recovery or the long idle interval.

[Chromium's process-per-site switch](https://github.com/chromium/chromium/blob/main/content/public/common/content_switches.cc#L474-L483) requests consolidation for every site. [Chromium checks the switch when choosing a process](https://github.com/chromium/chromium/blob/main/content/browser/site_info.cc#L793-L803). The isolated trial actually placed nine Gardens, four PDF viewers, both Terminals, Plan, Settings, browser chrome, dictation, voice, notifications and the prepared home page in **one renderer**. A crash there could affect 22 documents. The nine loopback website tabs shared a separate renderer. Five shell and spare processes remained. Ordinary sites across different domains could share less than the loopback fixture.

During the initial minute, tree CPU was 28.564 / 25.044 CPU seconds per minute. The control recorded process churn and the two arms recorded 156 / 199 requests. This is a short observation, insufficient for a CPU claim.

## Reproduction

Use the [rebuilt standalone setup](rebuilt-residency-2026-12-14.md) with the [residency driver](../../qa/electron/specs/investigation/tab-residency.spec.ts). Select `BREADBOARD_QA_RESIDENCY=defaults`, 26 tabs, nine keep-loaded choices and `BREADBOARD_QA_RESIDENCY_SCENARIO=graphics-return`. Set `BREADBOARD_QA_PROCESS_PER_SITE=1` for the first run, then `0` for the control. Leave both the renderer-size and graphics-release experiments unset.

```powershell
node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
```

The [summarizer](../../qa/electron/summarize-residency.mjs) compares the control first, verifies the same set of pages, helpers and spares at each checkpoint and rejects any renderer shared between a browser site and app pages. It counts every renderer once. This switch exists only in the isolated QA harness.
