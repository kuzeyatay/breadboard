// Isolated Windows shell experiments with no system input. Run from the repo
// root after building desktop. A supplied control dist can predate the change.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { assertWindowsCommitHeadroom } from "./commit-preflight.mjs";

const { values, positionals } = parseArgs({
  allowPositionals:true, options:{
    control:{type:"string"}, baseline:{type:"boolean"}, "default-keep":{type:"boolean"}, "switches-only":{type:"boolean"},
    tabs:{type:"string"}, cycles:{type:"string"}, "phase-ms":{type:"string"},
  }
});
const [scenario, output] = positionals;
if (process.platform !== "win32" || positionals.length !== 2 ||
    !["quiet","soak","lifecycle","returns","revisit","predict","matched"].includes(scenario)) {
  throw Error("Windows only. Expected quiet|soak|lifecycle|returns|predict|revisit|matched output [--baseline] [--control=dist] [--default-keep] [--tabs=26] [--cycles=1] [--phase-ms=15000]");
}
const prediction = scenario === "predict";
const control = Boolean(values.control || (values.baseline && !prediction));
const returns = scenario === "returns" || prediction, lifecycle = scenario === "lifecycle";
if ((control || values["default-keep"]) && (returns || lifecycle)) throw Error("The failure and return drills require the test policy and fixture pinning.");
const desktop = path.resolve(import.meta.dirname, "..");
const dist = path.resolve(values.control ?? path.join(desktop, "dist"));
if (!existsSync(path.join(dist, "main/window-manager.js"))) throw Error("Build desktop first.");
const count = Number(values.tabs ?? (lifecycle ? 5 : 26));
const ms = Number(values["phase-ms"] ?? ({ soak:1800000, quiet:300000, matched:5000 }[scenario] ?? 1600));
const cycles = Number(values.cycles ?? (scenario === "matched" ? 5 : 1));
if (![5,15,26,30].includes(count) || !Number.isInteger(ms) || ms < 1000 || ms > 1800000 ||
    !Number.isInteger(cycles) || cycles < 1 || cycles > 100 ||
    (lifecycle && count !== 5) || (scenario === "soak" && ms !== 1800000) ||
    (returns && (values.tabs || values.cycles || values["phase-ms"]))) throw Error("Invalid scenario size or duration.");
const env = { ...process.env };
delete env.BREADBOARD_QA_COMPARE_PRELOAD;
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_TEST_CONTEXT;
for (const key of ["TAB_RESTORE","TAB_SLEEP","TRIM_SPARES","THROTTLE_MINIMIZED","COALESCE_BACKGROUND_TABS"]) {
  env["BREADBOARD_"+key] = control ? "0" : "1";
}
env.BREADBOARD_TAB_PRESSURE = control ? "off" : "rank";
env.BREADBOARD_TAB_PREPARE = lifecycle || (prediction && !values.baseline) ? "1" : "0";
env.BREADBOARD_QA_DEFAULT_KEEP = values["default-keep"] ? "1" : "0";
env.BREADBOARD_QA_LIFECYCLE = lifecycle ? "1" : "0";
env.BREADBOARD_QA_SOAK = ["soak","revisit"].includes(scenario) ? "1" : "0";
env.BREADBOARD_QA_ADVANCE_IDLE = scenario === "revisit" ? "1" : "0";
env.BREADBOARD_QA_MATCHED = scenario === "matched" ? "1" : "0";
if (values["switches-only"] && scenario !== "matched") throw Error("--switches-only requires matched mode");
env.BREADBOARD_QA_SWITCHES_ONLY = values["switches-only"] ? "1" : "0";
if (scenario === "matched") {
  if (control || values["default-keep"] || cycles > 10) throw Error("Matched mode runs both arms. Use 1–10 cycles.");
  // Register window event handlers once. The helper selects one policy per
  // interval, then waits for a full pool and restores the control settings.
  env.BREADBOARD_TAB_RESTORE = env.BREADBOARD_TAB_SLEEP = env.BREADBOARD_COALESCE_BACKGROUND_TABS = "0";
  env.BREADBOARD_TAB_PRESSURE = "off";
}
// Opening the entire population is the peak. Include the sampler and room
// for concurrent system activity before committing to a long timed trial.
const estimateMb = returns || count===5 ? 900 : count===15 ? 2000 : count===30 ? 3900 : 3584;
const {reserveMb} = assertWindowsCommitHeadroom({ operation:scenario+" tab fixture", estimateMb });
env.BREADBOARD_QA_RESERVE_MB = String(reserveMb);
mkdirSync(output, {recursive:true});
const dir = mkdtempSync(path.resolve(output, scenario+"-"));
console.log(dir);
const args = returns ? ["tab-switch-activity.cjs", dir, dist, "50", prediction ? "--prediction" : "--returns"]
  : ["tab-resource-workload.cjs", dir, String(count), String(ms), String(cycles), dist];
args[0] = path.join(desktop, "tests/fixtures", args[0]);
const electron = createRequire(import.meta.url)("electron");
// Each matched cycle includes two 50-switch trials and three distinct
// minimized intervals. Include both unchanged controls and sampler overhead.
const timeout = scenario === "matched"
  ? 240000 + (cycles + 1) * (70000 + ms * 3)
  : 240000 + cycles*10000 + ms*3;
const child = spawnSync(electron, args, { env, windowsHide:true, stdio:"inherit", timeout });
if (child.error) throw child.error;
if (child.status !== 0) throw Error("Fixture failed. Retain the partial report separately.");
