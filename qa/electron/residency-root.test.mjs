import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";

// Playwright compiles the spec's ES imports under the checkout's CommonJS
// package. Load the same small, builtins-only helper without starting it.
const source = fs.readFileSync(new URL("./residency-root.ts", import.meta.url), "utf8");
const { residencyBuildFiles, residencyRoot, validateResidencyStage } =
  await import("data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(source)).toString("base64"));

const shell = ".tmp-qa-shell-Abc123";
test("the scratch root is opt-in, standalone only, and disjoint from QA profiles", () => {
  const runtime = "C:/Temp/breadboard-qa-runtime";
  assert.equal(residencyRoot({}, runtime), undefined);
  const stage = "D:/breadboard-scratch/mem-Abc123";
  const env = { BREADBOARD_QA_RESIDENCY_ROOT: stage, BREADBOARD_QA_DASHBOARD_MODE: "standalone" };
  for (const root of ["", "mem-Abc123", stage + "/..", stage + "/app", stage + "-other",
    stage.replace("D:", "C:"), stage.replace("scratch", "scratch/../breadboard-scratch")]) {
    assert.throws(() => residencyRoot({ ...env, BREADBOARD_QA_RESIDENCY_ROOT: root }, runtime), /scratch root/);
  }
  for (const extra of [{ BREADBOARD_QA_PACKAGED_EXE: "packaged" }, { ELECTRON_OVERRIDE_DIST_PATH: "other" },
    { BREADBOARD_QA_DASHBOARD_MODE: "hot" }]) {
    assert.throws(() => residencyRoot({ ...env, ...extra }, runtime), /unpackaged/);
  }
  for (const profile of [stage, win32.dirname(stage), stage + "/profiles"]) {
    assert.throws(() => residencyRoot(env, profile), /separate/);
  }
});

// Use tiny placeholder files in a disposable OS temp directory. Never touch
// the actual scratch volume, development installation, or runtime.
function fixture(t, alternateRuntime = false) {
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), "mem-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const write = (file, value = "fixture") => {
    fs.mkdirSync(dirname(join(root, file)), { recursive: true });
    fs.writeFileSync(join(root, file), value);
  };
  for (const file of [
    ...residencyBuildFiles(undefined, true), ...residencyBuildFiles(shell, true),
    "desktop/dist/main/main.js", "desktop/" + shell + "/main/main.js",
    "desktop/node_modules/electron/dist/electron.exe", "desktop/node_modules/electron/index.js",
    "desktop/build-resources/runtimes/node/node.exe", "desktop/build-resources/runtimes/python/python.exe",
    "chatmock/breadboard_runtime.py", "dashboard/scripts/runtime-v2-dashboard.mjs",
    "dashboard/public/quartz-runtime/test", "dashboard/node_modules/test",
    "dashboard/.next-desktop/standalone/node_modules/test",
  ]) write(alternateRuntime ? file.replace("desktop/build-resources/", "physical/") : file);
  write(".qa-residency-stage", "breadboard-residency-v1 " + basename(root) + "\n");
  write("desktop/package.json", JSON.stringify({ main: "dist/main/main.js" }));
  write("desktop/" + shell + "/package.json", JSON.stringify({ main: "main/main.js" }));
  write("desktop/node_modules/electron/package.json", JSON.stringify({ main: "index.js" }));
  write("desktop/node_modules/electron/path.txt", "electron.exe");
  return { root, write };
}

// Windows may briefly lock a newly created directory during indexing.
async function linkDirectory(source, destination) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.symlinkSync(source, destination, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (attempt === 4 || !["EPERM", "EBUSY"].includes(error.code)) throw error;
      await wait(50);
    }
  }
}

test("same physical binaries serve multiple arms and report keys stay relative", t => {
  const { root, write } = fixture(t);
  validateResidencyStage(root);
  write(".qa-results/runs/first/report.json");
  validateResidencyStage(root, shell);
  assert(residencyBuildFiles(shell, true).every(key => !win32.isAbsolute(key) && !key.includes("..")));
  assert.throws(() => validateResidencyStage(root, "../other"), /shell/);
  write(".qa-residency-stage", "breadboard-residency-v1 wrong");
  assert.throws(() => validateResidencyStage(root), /marker/);
});

test("the staged harness checks the scenario, supervisor and service inputs before launch", t => {
  const { root, write } = fixture(t);
  for (const file of ["qa/autonomous/scenarios.json", "desktop/build-resources/bin/runtime-supervisor.exe",
    "desktop/build-resources/bin/cua-driver/runtime-artifact.json", "hermes-config/system/chat-core.md",
    "agency-agents/divisions.json", "scripts/start-voicebox.mjs", "voicebox/backend/main.py"]) {
    fs.unlinkSync(join(root, file));
    assert.throws(() => validateResidencyStage(root, shell), /Missing or indirect/);
    write(file);
  }
});

test("reject redirected entry points and copied profile data", t => {
  const { root, write } = fixture(t);
  write("desktop/node_modules/electron/path.txt", "../other.exe");
  assert.throws(() => validateResidencyStage(root), /entry point/);
  write("desktop/node_modules/electron/path.txt", "electron.exe");
  write("dashboard/.env.production.local");
  assert.throws(() => validateResidencyStage(root), /profile data/);
});

test("reject a junction to a valid runtime directory and missing artifacts", async t => {
  const { root } = fixture(t, true);
  const original = join(root, "desktop/build-resources");
  const other = join(root, "physical");
  assert.throws(() => validateResidencyStage(root), /Missing/);
  await linkDirectory(other, original);
  assert.throws(() => validateResidencyStage(root), /indirect/);
});

test("refuse linked results before the harness can create its report", async t => {
  const { root } = fixture(t);
  const other = join(root, "other");
  fs.mkdirSync(other);
  await linkDirectory(other, join(root, ".qa-results"));
  assert.throws(() => validateResidencyStage(root), /indirect/);
  assert.deepEqual(fs.readdirSync(other), []);
});
