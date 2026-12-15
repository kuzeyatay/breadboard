# Windows runtime CPU and commit experiments

The source now enables the guarded commit shortcut and the single-query status read. Both apply at the next build with a matching supervisor. To roll either back, set its variable to `0` before launching a fresh runtime. Removing the override restores the new default. These tests left the installed application untouched.

| Variable | Effect of the listed value |
| --- | --- |
| `BREADBOARD_RUNTIME_FAST_COMMIT=0` | Restore the full system query on every guarded tick. |
| `BREADBOARD_RUNTIME_BATCH_STATUS=0` | Restore the per-service SQLite queries. |
| `BREADBOARD_CHATMOCK_SINGLE_BLAS=1` | Set `OPENBLAS_NUM_THREADS=1` only in the ChatMock service. |
| `BREADBOARD_CHATMOCK_IDLE_MODELS=1` | Pass the per-model idle setting only to ChatMock. |
| `BREADBOARD_RECALL_INDEX_FIRST=0` or `1` | Pass the explicit history index choice only to Dashboard. |
| `BREADBOARD_RECALL_SHARE_HEALTH=0` or `1` | Pass the explicit health probe choice only to Dashboard. |
| `BREADBOARD_RESOURCE_TRACE=1` | Pass the resource tracing option only to Dashboard. |

## Repeated child allocations on 14 December

The [Windows verification run](guard-churn-2026-12-14.json) used a fresh instrumented release build. A Node root spawned two children, one of which spawned a grandchild. Each descendant held a 24 MiB allocation for at least one second. Three pulses per run alternated with the root alone, in control, fast, fast, control order. The fixture used a 512 MiB job limit and the normal Windows reserve. A separate dashboard compilation ran concurrently, so this check concerns accounting and cleanup only.

| Mode | Guard polls | Full system reads | Shortcut reads | Complete memory records | Peak job commit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control, two runs | 411 | 411 | 0 | 50/50 | 174 MiB |
| Fast, two runs | 412 | 81 | 331 | 50/50 | 173 MiB |

Both modes detected all six pulses apiece. Sampled private commit rose 149–153 MiB including the Node processes. Each job returned to one root at about 24 MiB after each pulse. All four exits confirmed an empty process tree and complete peak accounting, without a resource shutdown. The benchmark checks reported samples separately from the aggregate guard poll counters. It cannot prove the timing of every allocation, exercise a recycled process ID deterministically or establish stop latency under sustained pressure.

To reproduce, build the separate helper and run the [fixture](../../native/runtime-supervisor/bench/guard-churn.mjs). No registered service or user profile is used.

```powershell
cargo build --manifest-path native/Cargo.toml -p breadboard-runtime-supervisor --locked --offline --release --features guard-bench --target-dir native/target/runtime-cpu-qa --jobs 1
node --test native/runtime-supervisor/bench/guard-churn.test.mjs
node native/runtime-supervisor/bench/guard-churn.mjs
```

## Matched trials after the restart

The [raw results](./runtime-cpu-2026-12-13.json) under `postRestart` contain five pairs per experiment in execution order. Each pair alternated which configuration ran first. All three experiments ran separately. These measurements attribute changes to one helper, one database workload or one isolated Python process. They cannot establish whole-app CPU savings, foreground FPS or tab latency.

| Median measurement | Original | Candidate |
| --- | ---: | ---: |
| Supervisor CPU time over six seconds | 62.5 ms | 15.625 ms |
| Supervisor private commit | 968 KiB | 968 KiB |
| Forced termination through receipt | 18 ms | 33 ms |
| SQLite process CPU for 100 status reads | 421.875 ms | 62.5 ms |
| Mean time per status read | 4.260 ms | 0.660 ms |
| Per-run p95 time per status read | 5.561 ms | 1.012 ms |
| Per-run p99 time per status read | 6.975 ms | 1.041 ms |

**Supervisor.** A fresh isolated release build included the burst-lease correction. Four pairs showed lower CPU. Windows reported CPU in coarse increments of 15.625 ms and one control interval recorded zero. Total CPU across the five windows fell from 453.125 to 140.625 ms. The candidate accounted for the job on all 1,200 polls with 859 fast and 341 full system readings. No handle growth occurred. Both arms emitted a median of 28 memory events.

The median forced stop rose by 15 ms in this repeat. The slowest stop was 41 ms on the control and 36 ms on the candidate. The earlier six-second pairs showed the opposite median change. The [supervisor loop](../../native/runtime-supervisor/src/main.rs) reads the stop channel immediately after the same 25 ms guarded wait and notification check in both modes. It sends a forced termination before the memory probe and rejects the shortcut once termination has been sent. The measurements include the time remaining in that wait and OS cleanup. The direct supervisor CLI still requires `--fast-commit-probe` for this path. The [runtime owner](../../native/runtime-core/src/process_owner.rs) supplies it only on guarded launches unless rolled back.

**Service status.** The new read reduced CPU, mean, p95 and p99 in all five pairs against the same temporary SQLite database in the same debug test process. Elapsed percentiles use nearest ranks within each 100-read run. The process CPU counter spans the entire run. Neither metric includes fixture construction.

**ChatMock.** Keep both options off. Import, model load and first query together took a median 1,257.8 / 1,254.6 ms. Single-threaded OpenBLAS again saved 482.3 MiB of private commit after serial batches (708.4 / 226.1 MiB) with little change in resident memory (242.2 / 241.2 MiB). Long batches slowed in four of five pairs. Across 15 batches per setting the median rose from 346.3 to 365.9 ms and the slowest batch rose from 377.7 to 580.4 ms.

The optional concurrency phase issued a short query 50 ms into an eight-item batch using the same model instance, three times per process. Short-query median and maximum times were 11.4 / 10.9 ms and 13.6 / 15.9 ms respectively. Overlapping batch medians were 372.3 / 374.3 ms. Every serial and overlapping output matched its reference hash. This check covers only one cached model. Earlier individual model expiry can add a cold reload on return and remains opt-in.

### Stop timing across the polling interval

The [isolated stop test](../../native/runtime-supervisor/bench/guard-stop.mjs) reused the same release helper and a fresh sleeping PowerShell target in each trial. The harness kept the Windows preflight reserve and allowed another 768 MiB for the fixture. The stop was sent after the third memory event at 12 requested offsets from 0 to 33 ms in 3 ms steps. Each offset had four matched pairs, twice with the control first. The clock starts on the driver's stop write. The two endpoints are receipt of the terminal record and closure of the helper's stdio after process exit. They include pipe and scheduling delays. There is no timestamp inside the helper for command dispatch.

The first pass exposed Windows timer rounding. Twelve requests clustered around four actual offsets. The second pass used a bounded wait in the driver before the stop write. All actual offsets in the second pass were within 0.029 ms of the request. Each pass took about a minute. Both are retained under `postRestart.guardStop` in the [raw measurements](./runtime-cpu-2026-12-13.json).

| Pass and endpoint, 48 pairs each | Original p50 / p95 / max (ms) | Fast p50 / p95 / max (ms) |
| --- | ---: | ---: |
| Coarse timer, receipt | 34.947 / 50.120 / 72.478 | 28.141 / 42.277 / 77.063 |
| Coarse timer, closure | 36.507 / 54.123 / 75.273 | 30.814 / 43.895 / 80.105 |
| Precise timer, receipt | 27.276 / 47.864 / 75.260 | 27.927 / 40.892 / 68.417 |
| Precise timer, closure | 29.068 / 50.236 / 78.680 | 29.276 / 42.218 / 70.406 |

The previous 15 ms median increase did not recur in either pass. In the precise pass the fast arm closed earlier in 30 of 48 pairs, with a median paired change of −0.955 ms. At the 30 ms offset the fast arm took roughly one extra poll or more in three of four pairs. Receipt timing was sensitive to the position of the command in the poll cycle. A single pair or phase cannot establish a shutdown guarantee. All 192 trials confirmed forced cleanup and complete peak accounting. In the precise pass all 944 polls in the fast arm accounted for the job, including 443 shortcut and 501 full readings. Keep the default with its explicit rollback. This experiment measures the helper's forced stop only. Real service shutdown and tab switching still require separate evidence.

## Supervisor

The original guard already shares one system reading per tick and limits memory events to a 250 ms cadence. With a single sleeping child, the dominant cost was the full system query. In the first five control trials, the 1,724 full queries cost 3,889 ms of wall time combined. Job membership and private commit sampling took 127 ms. The 214 telemetry events took 8 ms. The separate wait consumed 53.55 seconds of wall time, mostly asleep. Kernel CPU is reported separately from elapsed time.

The experiment keeps the 25 ms wait and fresh job membership and accounting at every tick. On healthy ticks it compares current system partition page counts to a second independent reading. It never uses the [process-specific bounds](https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/ns-sysinfoapi-memorystatusex) as system commit. The optional [Windows SDK function](https://github.com/microsoft/win32metadata/blob/main/generation/WinSDK/RecompiledIdlHeaders/um/memoryapi.h#L1015-L1058) is resolved at runtime. Unsupported systems, unexpected partition identity, overflow or disagreement all take the original path. The [system partition pseudo-handle](https://github.com/winsiderss/systeminformer/blob/master/phnt/include/ntmmapi.h#L1653-L1657) is checked against the launch capacity and both live bounds.

Launch, pre-resume, telemetry, pressure, new extrema, incomplete accounting, hard notifications and possible limit or burst changes still require [GetPerformanceInfo](https://learn.microsoft.com/en-us/windows/win32/api/psapi/nf-psapi-getperformanceinfo). A failed full observation retains the existing shutdown behavior. No observation, PID or process handle is reused across ticks.

### Isolated guard trial

Windows build 26200, 16 logical processors, Rust 1.98.0. Each run uses an isolated release supervisor with a sleeping PowerShell target. The order alternates within pairs. After 1.5 seconds of warmup, sample only the supervisor's CPU, private bytes and handle delta over ten seconds. Lifecycle counters include warmup and forced shutdown. Sleep timing on Windows varies with scheduling and load. A 25 ms requested wait is not a real-time guarantee.

Concurrent builds affected the first five pairs. Median CPU time fell from 578.125 to 62.5 ms, kernel time from 562.5 to 62.5 ms. Median private commit was 936 and 968 KiB respectively, with zero handle growth in every run. Forced stop took 42 and 47 ms at the median, with ranges of 30–162 and 46–55 ms. There were 1,394 fast and 352 full readings over 1,746 candidate polls. No job accounting poll was skipped. This is a scoped benchmark of the helper. Full desktop CPU, foreground frame pacing, sustained heavy recording, host scheduling deadlines and 26-tab behavior require separate evidence.

The build was retested before the restart in five alternating six-second pairs after restoring the exact original telemetry timing for disabled and unsupported hosts. Median supervisor CPU fell from 265.625 to 62.5 ms (76.5% lower), kernel time from 265.625 to 46.875 ms and forced stop from 44 to 30 ms. Both medians for private commit were 972 KiB. No handle growth was observed. Both modes emitted a total of 139 memory events. Every one of the 1,196 candidate polls accounted for the job and took a fresh system reading, with 938 fast and 258 full observations. Windows occasionally resumed either process later than the requested wait, so the trial cannot establish a hard scheduling deadline.

## Service status

The [controller](../../native/runtime-cli/src/service_engine.rs) takes multiple full snapshots per 100 ms tick. The original observation runs one query for IDs plus four per service. The [batched path](../../native/runtime-core/src/service_store.rs) keeps the same read transaction, ordering, row validation and error handling. Only the prepared statement is cached. State, denials, lease counts and expiration times are read from SQLite each time. Lease probes constrain service and state so they can use the existing covering index even with a long history of released leases.

Five alternating pairs of 100 snapshots on a temporary database with 40 services and 100,000 released leases reduced the statement count from 161 to one per snapshot. Debug-build mean elapsed times per snapshot were 10,936, 10,763, 11,002, 14,367 and 14,927 µs for the control and 1,749, 1,547, 1,877, 2,136 and 2,207 µs batched. The median fell from 11,002 to 1,877 µs. This is a database microbenchmark. Production controller CPU and latency under real traffic still need measurement.

## Helper ownership and Python allocations

Two read-only host censuses 5.1 minutes apart found eight persistent supervisors with valid parent creation times and one root child each. All eight held 88 handles in both observations. The second census had two additional younger, parented helpers. Neither observation justified terminating a service. The [owner](../../native/runtime-core/src/process_owner.rs) also has bounded reaping and Job Object cleanup, exercised by the lost-supervisor and parent-disconnect tests.

Windows [region metadata](https://learn.microsoft.com/en-us/windows/win32/api/memoryapi/nf-memoryapi-virtualqueryex) and [page residency](https://learn.microsoft.com/en-us/windows/win32/api/psapi/nf-psapi-queryworkingsetex) were sampled without reading application memory contents. The aggregates exclude mapped and image regions, so process private bytes can be higher. Hermes had 198.7 MiB in committed private regions and 186.9 MiB resident. It had no individual regions of 4 MiB or larger. ChatMock had 738.5 MiB committed in private regions and 221.4 MiB resident. Seventeen regions between 16 and 64 MiB accounted for 518.4 MiB of that commitment and only 30.7 MiB of residency. NumPy, OpenBLAS and ONNX Runtime were loaded in ChatMock. The isolated experiment below attributes the bulk of that difference to the NumPy import.

### Offline ChatMock inference

The [benchmark](../../native/runtime-supervisor/bench/chatmock-embeddings.py) uses the bundled Python, cached BGE-small-en-v1.5 ONNX weights and synthetic text. Each process imports NumPy and FastEmbed, loads the model from a specific local folder and embeds a short prompt followed by three repetitions of eight long inputs with ChatMock's batch size of two. It never uses an account, downloads a model or calls the active server. Other models, streaming turns and simultaneous real requests remain unmeasured.

Five pairs of fresh processes alternated which setting ran first. All ten processes returned identical SHA-256 digests for the short prompt and for all eight 384-dimensional outputs. [Raw timings and allocation counters](./runtime-cpu-2026-12-13.json) contain only test metrics and the synthetic output hashes.

| Median measurement | Default | Single OpenBLAS thread |
| --- | ---: | ---: |
| Private commit after NumPy import | 500.3 MiB | 18.3 MiB |
| Private commit after FastEmbed import | 547.2 MiB | 66.0 MiB |
| Private commit after first inference | 668.6 MiB | 186.0 MiB |
| Private commit after all inferences | 707.8 MiB | 225.5 MiB |
| Total working set after all inferences | 240.8 MiB | 239.8 MiB |
| Import, load and first inference together | 3,873.4 ms | 3,410.1 ms |
| First inference after load | 17.2 ms | 10.6 ms |
| Eight long inputs, 15 batches per setting | 862.4 ms | 895.7 ms |

The measured 482.3 MiB reduction is private commit. Resident memory barely changed. Long-input timings ranged from 568.8 to 1,113.8 ms by default and 524.2 to 1,258.5 ms with the switch. The pooled median was 3.9% slower with the switch. Keep this experiment off by default until the long-input tail and concurrent latency pass on a less variable host. No change was made to ONNX Runtime's inference thread settings, input size, batching or model weights.

### Follow-up on 14 December with two BLAS threads

The [paired benchmark](../../native/runtime-supervisor/bench/chatmock-matched.mjs) launched a fresh Python process for each arm. Five blocks each contained one unchanged pair and two comparisons in opposite orders. All 30 runs used the same cached model. The probe verified 16 or 2 threads in the loaded OpenBLAS library and identical short-query and batch output hashes. The [measurements](chatmock-threads-2026-12-14.json) include three serial batches and three concurrent trials per process.

| Metric across the ten comparison pairs | Default median | Two threads median | Default p95 | Two threads p95 |
| --- | ---: | ---: | ---: | ---: |
| Import, model load and first query, ms | 766.25 | 823.65 | 1,010.9 | 1,153.5 |
| Serial batch, ms | 301.4 | 308.75 | 449.9 | 376.8 |
| Query during batch, ms | 9.25 | 8.9 | 11.1 | 12.9 |
| Batch during query, ms | 313.5 | 306.1 | 654.9 | 367.0 |
| Commit after serial batches, MiB | 707.9 | 257.95 | 708.4 | 258.7 |
| Working set after serial batches, MiB | 241.85 | 240.85 | 242.3 | 241.3 |

Two threads saved about 450 MiB of private commit in the embedding process and only 1 MiB of working set. Startup took longer in seven of ten pairs. Timing varied even without a change, with median concurrent batch times of 313.4 and 354.8 ms in the unchanged series. A separate shell fixture was resident and system activity varied. Keep the current default until the user-facing first request and long requests pass under controlled conditions. The embedding process is outside the renderer and graphics target.

Repeat with `node native/runtime-supervisor/bench/chatmock-matched.mjs --threads=2` from the repository root on Windows with the bundled Python runtime and cached model.

## Safety checks

The isolated Windows run passed 58 supervisor unit tests, 4 ownership integration tests, 19 protocol tests, 43 process-owner tests, 59 environment tests and 51 service-store tests. The ignored database timing test was run separately. Coverage includes child creation and exit in both modes, job-wide hard-limit termination, forced and graceful stop, parent loss, denied launches, saturated arithmetic, independent service flags and exact batched status equivalence. The supervisor still opens fresh handles and confirms current job membership on every poll. Deterministic OS PID recycling, heavy simultaneous launches, long-running recording and real user interactions were outside these fixtures.

A subsequent review found a burst-lease bug in both modes. A 64 MiB job could claim the only lease even though its 4× ceiling allowed just 192 MiB of growth, below the 256 MiB minimum adjustment. It could then become a pressure victim without having borrowed any capacity. Both modes now require an applicable increase before requesting the lease. The standalone Rust test `burst_lease_requires_an_applicable_limit_increase` failed against the original policy and passed all six boundary checks after the fix.

After memory recovered, 235 targeted Windows tests passed with the fix in the debug supervisor. The initial sandbox run denied creation of a temporary trusted directory. The isolated rerun outside the sandbox passed without changing the checks. The original measurements predate the lease fix. The matched trials after restart used the corrected code in an isolated Cargo target.

After enabling both runtime changes, **236 tests passed with defaults and the same 236 passed with both switches set to zero**. Each pass included 59 supervisor unit tests, 4 ownership cases, 19 protocol cases, 43 process-owner, 60 environment and 51 service-store tests. This covered the explicit rollback setting, the default status entry point, Recall overrides in all three runtime modes and the dashboard-only trace setting. The two serial runs took 112.4 seconds including incremental compilation. The ignored SQLite benchmark ran separately. No installed binary was replaced.

## Reproduction

Use PowerShell 7 from the repository root with cached Rust dependencies. The release guard uses its own Cargo target. The optional `guard-bench` feature reports cumulative timings only in the instrumented binary. The ordinary build has no timing instrumentation.

```powershell
$env:CARGO_TARGET_DIR = Join-Path $PWD 'native/target/runtime-cpu-qa'
cargo build --locked --offline --jobs 1 --manifest-path native/Cargo.toml -p breadboard-runtime-supervisor --release --features guard-bench
.\native\runtime-supervisor\bench\guard.ps1 -Supervisor "$env:CARGO_TARGET_DIR/release/runtime-supervisor.exe" -Pairs 5 -Seconds 6
node native/runtime-supervisor/bench/guard-stop.mjs --coarse-timer
node native/runtime-supervisor/bench/guard-stop.mjs
$env:CARGO_TARGET_DIR = Join-Path $PWD 'native/target'
cargo test --locked --offline --jobs 1 --manifest-path native/Cargo.toml -p breadboard-runtime-core --lib benchmark_batched_service_snapshots -- --ignored --test-threads=1 --nocapture
foreach ($mode in @($null,'0')) {
    $env:BREADBOARD_RUNTIME_FAST_COMMIT = $mode
    $env:BREADBOARD_RUNTIME_BATCH_STATUS = $mode
    cargo test --locked --offline --jobs 1 --manifest-path native/Cargo.toml -p breadboard-runtime-core --lib -- process_owner::tests service_store::tests service_environment::tests --test-threads=1
    if ($LASTEXITCODE -ne 0) { throw 'Core checks failed' }
    cargo test --locked --offline --jobs 1 --manifest-path native/Cargo.toml -p breadboard-runtime-supervisor -- --test-threads=1
    if ($LASTEXITCODE -ne 0) { throw 'Supervisor checks failed' }
}
```

In a disposable PowerShell session with an existing model snapshot, repeat the two settings in alternating order. Use the same weights throughout.

```powershell
$snapshot = '.runtime/codex-desktop/embedding-models/models--qdrant--bge-small-en-v1.5-onnx-q/snapshots/52398278842ec682c6f32300af41344b1c0b0bb2'
foreach ($threads in @($null,'1','1',$null,$null,'1','1',$null,$null,'1')) {
    $env:OPENBLAS_NUM_THREADS = $threads
    .\desktop\build-resources\runtimes\python\python.exe -I -B native/runtime-supervisor/bench/chatmock-embeddings.py $snapshot --concurrent
}
```
