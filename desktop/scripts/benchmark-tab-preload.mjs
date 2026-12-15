// Compare two compiled app preloads with the same desktop shell and tab policy.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { assertWindowsCommitHeadroom } from "./commit-preflight.mjs";

const [original, revised, out] = process.argv.slice(2);
if (process.platform !== "win32" || !out) throw Error("Expected control.js candidate.js output on Windows");
const desktop = path.resolve(import.meta.dirname, "..");
const electron = createRequire(import.meta.url)("electron");
const sha = filename => createHash("sha256").update(readFileSync(filename)).digest("hex");
const fingerprints = { control: sha(original), candidate: sha(revised) };
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(path.resolve(out, "preloads-"));
console.log(dir);
const env = { ...process.env, BREADBOARD_QA_MATCHED: "1", BREADBOARD_QA_COMPARE_PRELOAD: "1" };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_TEST_CONTEXT;
for (const name of ["TAB_SLEEP","TAB_PREPARE","TAB_RESTORE","TAB_PRESSURE","TRIM_SPARES",
  "THROTTLE_MINIMIZED","COALESCE_BACKGROUND_TABS","QA_DEFAULT_KEEP","QA_LIFECYCLE","QA_SOAK"]) {
  delete env["BREADBOARD_" + name];
}
const result = { fingerprints, tabs: 26, pairs: 5, switches: 50, rows: [] };
const quantile = (values, p) => [...values].sort((a,b) => a-b)[Math.ceil(p*values.length)-1];
const times = series => Object.fromEntries(["visibleMs","usableMs"].map(key => {
  const values = series.map(s => s[key]);
  return [key, { p50: quantile(values, .5), p95: quantile(values, .95), p99: quantile(values, .99) }];
}));
const pooled = { control: [], candidate: [] };
for (let pair = 0; pair <= result.pairs; pair++) {
  const order = !pair ? ["control","control"] : pair % 2 ? ["control","candidate"] : ["candidate","control"];
  for (const arm of order) {
    const { reserveMb } = assertWindowsCommitHeadroom({ operation: "26-tab preload comparison", estimateMb: 3584 });
    const preload = arm === "control" ? original : revised;
    if (sha(preload) !== fingerprints[arm]) throw Error("Preload changed during trial");
    const child = spawnSync(electron, [
      path.join(desktop, "tests/fixtures/tab-resource-workload.cjs"), dir, String(result.tabs), "6000", "1",
      path.join(desktop, "dist"), path.resolve(preload),
    ], { env: { ...env, BREADBOARD_QA_RESERVE_MB: String(reserveMb),
      BREADBOARD_CAD_HINT_ON_DEMAND: arm === "candidate" ? "1" : "0" }, windowsHide: true,
      encoding: "utf8", timeout: 180000 });
    const name = child.stdout?.match(/^report (bb-resource-[A-Za-z0-9]+)/m)?.[1];
    if (!name || child.status !== 0) throw child.error ?? Error(child.stderr?.slice(-900) || "Fixture failed");
    const file = path.join(dir, name, "report.json");
    const row = JSON.parse(readFileSync(file, "utf8"));
    if (!row.complete || row.switches.length !== result.switches || row.switches.some(s => s.incorrect !== 0) ||
        row.count !== result.tabs || row.phases.length !== 1) throw Error("Incomplete preload test");
    const { electron: version, display, flags, switches } = row;
    result.rows.push({ pair, arm, hash: sha(file), version, display, flags,
      firstSourceMs: row.firstSourceMs, reading: row.phases[0], unexpected: 0, ...times(switches) });
    if (pair) pooled[arm].push(...switches);
    console.log(pair, arm, row.phases[0].cpuSecondsPerMinute, times(switches).usableMs.p95);
    writeFileSync(path.join(dir, "comparison.json"), JSON.stringify(result, null, 2));
  }
}
result.pooled = Object.fromEntries(Object.entries(pooled).map(([arm, series]) => {
  const rows = result.rows.filter(row => row.pair && row.arm === arm);
  return [arm, { switches: series.length, ...times(series),
    medianCpuSecondsPerMinute: quantile(rows.map(r => r.reading.cpuSecondsPerMinute), .5) }];
}));
console.log(result.pooled);
writeFileSync(path.join(dir, "comparison.json"), JSON.stringify(result, null, 2) + "\n");
