# Breadboard performance checks on December 22

The [acceptance criteria](normal-session-2026-12-19.md) use paired medians of total application CPU seconds and time-weighted private working set. A pass needs both a 30% CPU reduction and a 25% RAM reduction with unchanged visuals and no measurable increase in long-idle return time. The [December 20](normal-session-2026-12-20.md) and [December 21](normal-session-2026-12-21.md) reports include the desktop host comparison, component experiments and the Terminal glass investigation. All times below are UTC.

## Live lean app

The December 21 build started at 23:12:54. From 23:12:58 to 00:00:51, the live Windows process tree averaged 3,018 MiB of private working set across 172 observations and peaked at 4,477 MiB. The observed CPU total was 3,139 seconds. Renderers used 31.9% of that CPU, the GPU process 26.0%, Dashboard processes 12.1% and screen capture 10.5%. The last 21 minutes averaged 2,965 MiB, with 65.7% of observed CPU time in renderers and graphics.

This process tree uses the user's profile. No account data or command lines are reported. Short-lived processes and work between a final observation and process exit can be missed. Other work, including the isolated desktop on the same machine, can affect memory residency and elapsed time. There was a 53-second gap between two observations. This is a description of a live launch, not a comparison.

## Method for the isolated desktop

Each launch uses a fresh disposable local account, 100 chats, 10,000 messages, 20 notes per Garden and the dark random-color Terminal wallpaper. The 8-tab and 26-tab tests use two and nine Gardens respectively. The harness drives the real Electron shell, production-mode Next.js output and native graphics on Windows. The application is a repository build. It does not represent a signed installer or include active microphone capture, remote model requests or due scheduler jobs.

A Windows Job Object measures CPU from the application launch through shutdown. The observer runs outside the job. The sampler now reads process and GPU counters in bulk, queries the identities of new members and falls back to the original CIM collection if those counters are unavailable. It retains PID and birth time together. The comparison still rejects gaps over five seconds, mean intervals above 2.1 seconds, incomplete sessions and lost input or scroll position. The sampler does not record command lines.

A previous display configuration and an interrupted session with three sampling gaps over seven seconds are excluded. The first cold launch on D after the reboot failed during creation of the disposable Gardens. Three public interface assets also returned 502 during setup. No timing data from that attempt was used. The next startup completed setup without changing the deadlines or workload.

## Minimized desktop windows

One earlier control window kept its first Garden visible to the browser throughout minimization. In about 301 seconds it completed 60 requests each for the Quartz preview, knowledge graph and thought topology, and 30 to the chat sessions endpoint. That run ended early following a host interruption and cannot supply an acceptance result.

The desktop now reports minimization separately from focus. Only opted-in client timers use it to defer updates. The active app tab and visible split panes receive the change without a session write, changing tab residency or rescheduling the spare pool. Notifications, active work and ordinary rendering use their existing policies. A second-monitor window remains current even with focus elsewhere.

The old scheduler ran all 60 deferred ticks while minimized in a deterministic test. The revised one waits until a pane is available, runs one catch-up and skips the duplicate focus refresh. Both modes kept the ordinary and explicitly required timers running.

## Startup race and test data

A fresh local launch failed before any performance sample. Registration reported a locked database after hashing the password. In a temporary SQLite database with write-ahead logging, a second writer could commit between the first-account count and the account insert. The old code then failed to upgrade its read snapshot. The registration transaction now reserves the write after hashing, before the count. The regression test places the same write inside the count and checks that it can finish immediately after registration. A second user still cannot register. All six first-account checks passed.

Control run `20261221233612-31240-5e1e92b0` completed the 45-minute workload with 1,737 samples, maximum gap 3.496 seconds, 3,275 CPU seconds and 3,179 MiB average private working set. Its 15-minute PDF visit had zero scroll drift and its 30-minute draft survived. However, 117 requests for the status of a goal used invalid synthetic conversation identifiers. I excluded this run from the comparison. Both builds now get the same valid public identifiers and 100 owned local runtime bindings. The fixtures create no running tasks.

The sampler labels a known Node or Python service by a fixed string, once per process lifetime. An unrecognized service remains in its process role. Service subtotals are already included in role and process-tree totals. The sampler test checks that a child launch argument cannot appear in output. The comparison test covers the same PID being reused by two services, the time weighting and a capture containing a label outside the allowlist.

### Related checks

- The desktop minimization and tab tests passed 40 checks. The focused Dashboard group passed 56 checks before encountering the existing extensionless speech import in the separate renderer lifecycle file.
- Running that file with local TypeScript resolution and Node type transformation exposed the same 17 passes and seven failed assertions on the saved original tree and the current one. These concern Garden card positioning, an artifact cache call count, player cleanup, object URL and listener counts, image studio canvases and a voice timer. The file still fails with the ordinary Node loader. These checks have not been counted as passing.
- The real Garden animation probe `20261222002517-30928-41a61fd5` recorded 899 and 900 avatar frames in two 15-second controls. Those intervals took 7.28 and 6.20 seconds of Electron CPU. Pausing just the CSS and Web Animations effects in the disposable page took 10.58 and 5.96 seconds. Suppressing just JS animation frames took 5.41 and 3.77 seconds. Stopping both took 1.52 and 1.62 seconds. These diagnostic modes change what is visible and are excluded from production. The frame rate, motion, drawing quality and effects in the foreground stay the same.

## Combined lean launch and glass verification

The isolated baseline and candidate each passed `availableDashboardBuild` against their own inputs. The baseline Dashboard fingerprint starts with `4613d8fd` and the candidate with `cb1a159c`. The latter finished on D at 02:05:19 after 94 minutes 35 seconds and stayed above 20,777 MiB of free Windows commit. Both staged copies have identical session and sampler files. These separate builds let ordinary development continue on the main checkout without changing a timed run.

The local lean launch on C started at 02:05:25, finished the Dashboard build at 02:12:05 and opened Breadboard at 02:13:00. The compiler's highest observed private commitment was 23,816 MiB. The launcher verified 30,084 server modules, native inference, audio and image libraries. PID 22848 was responsive with Memory Saver active and the Dashboard and ChatMock processes running. This combined build also contains the separate answers work. Four source hashes matched before and after compilation. The post-launch fingerprint differed after an edit at 02:13:01 to the unrelated offline script `dashboard/scripts/answer-clarity/follow-up-audit.mjs`. No change to production sources was found between manifest creation and this check.

The combined build ran with a disposable account in a separate real Electron window. Run `20261222021452-29260-2c08f9fd` followed the dark Terminal for 49.4 seconds, four rapid switches, 22.4 seconds away and another 26 seconds on return. The 26 glass lenses were present and all 16 opaque test locations changed on return. Of 254 large backdrop changes before switching, 35 during rapid returns and 124 after resuming, **zero left the lens stuck**. The first correct color and click succeeded on all 20 Garden probes with no other or outgoing colors. The slowest first click took 936 ms during this diagnostic, which included screenshot work. It is excluded from latency comparisons. No React 418 hydration error was recorded.

A passive observer sampled the live app 48 times from 02:13:06 to 02:27:44. Private working set averaged 2,902 MiB and peaked at 4,238 MiB. The tree used at least 1,246 seconds of CPU, of which the renderers used 28.0%, GPU process 25.3%, screen capture 19.4% and Dashboard processes 9.3%. This includes startup and work during the separate QA launches. The maximum observation interval was 23.8 seconds. Neither the user's inputs nor the time window were held constant between this launch and the one at 23:12. Subtracting their averages would be misleading.

## Preflight on the staged builds

The two launches of a disposable profile use different loopback ports. The local storage value alone left one pilot in light mode. Setup now writes and reads back the manual dark theme through the desktop appearance bridge on the test account only. All 43 session QA checks and the TypeScript check passed at this point.

Two shortened runs timed out painting a PDF after restoring the window. Both had already made the first PDF round trip without offset drift. Additional failure diagnostics now record the destination page number, visibility, connection, canvas width and geometry. The timeout and input sequence stay unchanged. Candidate pilot `20261222022723-30092-9d154c69` reached all 50 switches on the same hardware, with 26 lenses, zero PDF drift and 29 successful goal lookups on the measured launch. Shortened runs do not establish long-idle latency.
