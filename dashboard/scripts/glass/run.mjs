// From the repository root, with the desktop and dashboard dependencies installed
// node dashboard/scripts/glass/run.mjs .tmp/glass.json [--unified] [--warmup] [--depth-trial] [--cycles=100] [--control-only] [--pairs=5] [--duration-ms=4000] [--theme=light] [--strict]
// --depth-trial keeps pausing hidden work in both arms and tests only the WebGL2 depth attachments.
// --low-end-trial uses separate matched Electron launches, with the same drawing settings.
// --renderer-trial=limit-six-small-heap-low-end repeats the tab residency policy.
// --stages runs additional instrumented draws after the normal measurements.
import { compareTrials, glassPairPlan, glassRendererFlags } from "./timing.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { buildTerminalGlassFixture } from "../../tests/helpers/terminal-glass-fixture.mjs";
import { assertWindowsCommitHeadroom } from "../../../desktop/scripts/commit-preflight.mjs";

const [destination, ...options] = process.argv.slice(2);
if (!destination || destination.startsWith("--")) throw Error("Provide a destination JSON file");
const out = path.resolve(destination);
if (fs.existsSync(out)) throw Error("Use a new report path");
let rendererTrial;
let painterSource;
for (const option of options) {
  if (option.startsWith("--painter-control=")) {
    if (painterSource !== undefined) throw Error("Provide only one control painter");
    const file = path.resolve(option.slice("--painter-control=".length));
    if (path.basename(file) !== "ambient-canvas.tsx") throw Error("Use a saved ambient-canvas.tsx as the control");
    painterSource = fs.readFileSync(file, "utf8");
    continue;
  }
  if (option.startsWith("--renderer-trial=")) {
    if (rendererTrial || options.includes("--low-end-trial")) throw Error("Select only one renderer trial");
    rendererTrial = option.slice("--renderer-trial=".length);
    glassRendererFlags(rendererTrial, true);
    continue;
  }
  if (!["--control-only", "--unified", "--strict", "--warmup", "--depth-trial", "--low-end-trial", "--theme=light", "--theme=dark", "--stages"].includes(option) && !/^--(?:pairs|cycles|duration-ms)=\d+$/.test(option)) {
    throw Error("Unknown option " + option);
  }
}
function integer(name, fallback, min, max) {
  const value = Number(options.find(s => s.startsWith("--" + name + "="))?.split("=")[1] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw Error("Invalid " + name);
  return value;
}
const config = {
  stages: options.includes("--stages"),
  painterTrial: painterSource !== undefined,
  warmup: options.includes("--warmup"),
  depthTrial: options.includes("--depth-trial"),
  lowEndTrial: !!rendererTrial || options.includes("--low-end-trial"),
  rendererTrial,
  controlOnly: options.includes("--control-only"),
  unified: options.includes("--unified"),
  themes: options.some(option => option.startsWith("--theme="))
    ? options.filter(option => option.startsWith("--theme=")).map(option => option.slice(8)) : ["dark", "light"],
  pairs: integer("pairs", 5, 1, 50),
  cycles: integer("cycles", 0, 0, 100),
  durationMs: integer("duration-ms", 4000, 1000, 30000),
};
if (config.cycles && !config.unified) throw Error("--cycles needs a unified guest");
if (config.painterTrial && (!config.unified || !config.warmup || config.depthTrial || config.lowEndTrial || config.controlOnly)) {
  throw Error("Use --painter-control with --unified --warmup and no other trial");
}
if (config.lowEndTrial && (!config.unified || !config.warmup || config.controlOnly || config.depthTrial ||
    new Set(config.themes).size !== config.themes.length)) {
  throw Error("Use --low-end-trial with --unified --warmup and no other trial");
}
assertWindowsCommitHeadroom({ operation: "Liquid Glass presentation test", estimateMb: 2048 });
const electron = createRequire(path.resolve(import.meta.dirname, "../../../desktop/package.json"))("electron");
const { css, js } = await buildTerminalGlassFixture();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-glass-"));
try {
  if (config.unified) {
    // Load the installed shell bundle, but trace the current guest policy
    // from source even when the last desktop build predates a policy change.
    await build({
      entryPoints: [path.resolve(import.meta.dirname, "../../../desktop/src/main/unified-surfaces.ts")],
      outfile: path.join(scratch, "surfaces.cjs"), platform: "node", bundle: true, external: ["electron"],
    });
  }
  fs.writeFileSync(path.join(scratch, "fixture.css"), css);
  fs.writeFileSync(path.join(scratch, "fixture.js"), js);
  if (config.painterTrial) {
    const control = await buildTerminalGlassFixture({ painterSource });
    if (control.css !== css) throw Error("Painter control changed the fixture CSS");
    fs.writeFileSync(path.join(scratch, "control.js"), control.js);
  }
  fs.writeFileSync(path.join(scratch, "fixture.html"), '<!doctype html><html><head><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div></body></html>');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  async function record(settings) {
    fs.writeFileSync(path.join(scratch, "config.json"), JSON.stringify(settings));
    const args = [path.join(import.meta.dirname, "record.mjs"), scratch];
    if (config.painterTrial) {
      const { MemorySaver } = createRequire(import.meta.url)("../../../desktop/dist/main/memory-saver.js");
      args.push(...new MemorySaver(scratch, []).launchArgs());
    }
    if (settings.lowEndTrial) args.push(...glassRendererFlags(settings.rendererTrial ?? "low-end", settings.arm === "candidate"));
    const child = spawn(electron, args, { windowsHide: true, stdio: "inherit", env });
    const [code] = await once(child, "exit");
    if (code !== 0) throw Error("Glass trial exited with " + code);
    return JSON.parse(fs.readFileSync(path.join(scratch, "report.json"), "utf8"));
  }
  async function devicePolicyTrials() {
    const samples = Object.fromEntries(config.themes.map(t => [t, []]));
    const data = { config, samples, comparison: {}, launches: [] };
    for (let index = 0; index < config.pairs; index++) {
      const themes = index % 2 ? [...config.themes].reverse() : config.themes;
      for (const arm of glassPairPlan(index, 0).order) {
        const run = await record({ ...config, index, arm, themes });
        if (run.config.index !== index || run.config.arm !== arm || !run.warmup) throw Error("Missing glass launch");
        for (const key of ["electron", "hz", "onBattery"]) {
          if (!index && !data.launches.length) data[key] = run[key];
          if (run[key] !== data[key]) throw Error("Changed " + key + " between launches");
        }
        data.launches.push({ index, arm, themes, warmup: run.warmup });
        for (const theme of themes) (samples[theme][index] ??= {})[arm] = run.samples[theme];
      }
    }
    for (const theme of config.themes) data.comparison[theme] = compareTrials(samples[theme], data.hz, config);
    return data;
  }
  const data = config.lowEndTrial ? await devicePolicyTrials() : await record(config);
  const { comparison } = data;
  console.log(JSON.stringify(comparison, null, 2));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(data), { flag: "wx" });
  if (options.includes("--strict") && Object.values(comparison).some(row => row.review.length > 0)) process.exitCode = 1;
} finally {
  if (path.dirname(scratch) === path.resolve(os.tmpdir()) && path.basename(scratch).startsWith("breadboard-glass-")) {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
