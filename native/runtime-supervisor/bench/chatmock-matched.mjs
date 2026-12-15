// Windows, local snapshot only. Run with node chatmock-matched.mjs [--threads=2].
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertWindowsCommitHeadroom } from "../../../desktop/scripts/commit-preflight.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const python = join(root, "desktop/build-resources/runtimes/python/python.exe");
const script = fileURLToPath(new URL("chatmock-embeddings.py", import.meta.url));
const snapshot = "52398278842ec682c6f32300af41344b1c0b0bb2";
const model = join(root, ".runtime/codex-desktop/embedding-models",
  "models--qdrant--bge-small-en-v1.5-onnx-q/snapshots", snapshot);
const stages = ["initial", "numpy", "fastembed", "first", "final", "afterConcurrent"];
const timings = ["importMs", "loadMs", "firstMs", "startupMs",
  "batchMs", "concurrentBatchMs", "concurrentQueryMs"];

export function childEnvironment(threads, source = process.env) {
  // Avoid inheriting OpenBLAS, GOTO, OMP or model-specific overrides in either arm.
  const env = {};
  for (const key of ["SystemRoot", "WINDIR", "SYSTEMDRIVE", "PATH", "TEMP", "TMP",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  if (threads !== null) env.OPENBLAS_NUM_THREADS = String(threads);
  return env;
}

function runChild(threads) {
  assertWindowsCommitHeadroom({ operation: "Offline ChatMock inference", estimateMb: 1024 });
  const output = execFileSync(python, ["-I", "-B", script, model, "--concurrent", "--check-blas"],
    { windowsHide: true, encoding: "utf8", timeout: 90_000, env: childEnvironment(threads) });
  return JSON.parse(output);
}

const round = value => Math.round(value * 100) / 100;
function stats(values) {
  assert.ok(values.every(value => Number.isFinite(value) && value >= 0), "Invalid sample");
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return {
    n: values.length,
    p50: values.length % 2 ? values[mid] : round((values[mid - 1] + values[mid]) / 2),
    p95: values[Math.ceil(values.length * 0.95) - 1],
    max: values.at(-1),
  };
}

function summarize(rows) {
  const summary = { effectiveThreads: rows[0].effectiveThreads };
  for (const name of timings) summary[name] = stats(rows.flatMap(row => row[name]));
  for (const stage of stages) {
    summary[stage] = {
      commitMiB: stats(rows.map(row => row[stage].commitMiB)),
      workingSetMiB: stats(rows.map(row => row[stage].workingSetMiB)),
    };
  }
  return summary;
}

export function compare(threads, trial) {
  assert.ok([1, 2, 4, 8].includes(threads), "Choose a thread count of 1, 2, 4 or 8");
  const rows = [];
  // One unchanged A/A pair and two opposite-order A/B pairs in each block.
  // Each child is a new process. No imported model or thread pool is reused.
  for (let block = 0; block < 5; block++) {
    for (const [offset, arms] of [["control", "repeat"], ["control", "candidate"],
      ["candidate", "control"]].entries()) {
      const pair = block * 3 + offset + 1;
      const series = offset === 0 ? "AA" : "AB";
      for (const arm of arms) {
        const requested = arm === "candidate" ? threads : null;
        const row = trial(requested);
        assert.equal(row.threads, requested === null ? null : String(requested));
        assert.ok(Number.isInteger(row.effectiveThreads) && row.effectiveThreads > 0);
        if (rows.length === 0) {
          assert.ok(row.effectiveThreads > threads, "Control already at or below requested count");
          for (const key of ["firstHash", "batchHash"]) assert.match(row[key], /^[a-f0-9]{64}$/);
        } else {
          assert.equal(row.effectiveThreads, requested ?? rows[0].effectiveThreads,
            "Effective OpenBLAS thread count changed or the override did not take effect");
          assert.equal(row.firstHash, rows[0].firstHash, "Short query output changed");
          assert.equal(row.batchHash, rows[0].batchHash, "Batch output changed");
        }
        for (const key of ["batchMs", "concurrentBatchMs", "concurrentQueryMs"]) {
          assert.ok(Array.isArray(row[key]) && row[key].length === 3, "Incomplete workload");
        }
        const startupMs = round(row.importMs + row.loadMs + row.firstMs);
        rows.push({ ...row, pair, series, arm, startupMs });
      }
    }
  }
  const summary = {};
  for (const [series, other] of [["AA", "repeat"], ["AB", "candidate"]]) {
    const select = arm => rows.filter(row => row.series === series && row.arm === arm);
    const control = select("control"), comparison = select(other);
    const slowerPairs = {};
    for (const key of timings) {
      const median = row => stats([].concat(row[key])).p50;
      slowerPairs[key] = comparison.filter((row, i) => median(row) > median(control[i])).length;
    }
    summary[series] = { pairs: control.length, control: summarize(control),
      [other]: summarize(comparison), slowerPairs };
  }
  return { snapshot, threads, summary, rows };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.platform, "win32");
  const { values } = parseArgs({ options: { threads: { type: "string", default: "2" } } });
  assert.ok(existsSync(python), "Missing bundled Windows Python");
  assert.ok(existsSync(join(model, "model_optimized.onnx")), "Missing cached BGE snapshot");
  const dir = join(root, "native/target/runtime-cpu-qa");
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const report = compare(Number(values.threads), runChild);
  const file = join(dir, `chatmock-${report.threads}-threads-${started}.json`);
  writeFileSync(file, JSON.stringify({ startedAt: new Date(started), elapsedMs: Date.now() - started,
    ...report }, null, 2) + "\n", { flag: "wx" });
  console.log(file);
  for (const [series, { control, repeat, candidate, slowerPairs }] of Object.entries(report.summary)) {
    console.log(series, JSON.stringify({ slowerPairs, arms: [control, repeat ?? candidate].map(
      ({ effectiveThreads, startupMs, batchMs, concurrentQueryMs, concurrentBatchMs, final }) =>
        ({ effectiveThreads, startupMs, batchMs, concurrentQueryMs, concurrentBatchMs, final }),
    ) }));
  }
}
