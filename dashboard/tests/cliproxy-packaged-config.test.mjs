import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

function runPackagedLauncher(t, fault) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cliproxy-config-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scripts = path.join(dir, "resources/app-services/dashboard/scripts");
  const bin = path.join(dir, "resources/bin");
  const data = path.join(dir, "Data");
  const home = path.join(data, "cliproxy");
  for (const folder of [scripts, bin, home]) fs.mkdirSync(folder, { recursive: true });
  for (const name of ["runtime-v2-cliproxy-service.mjs", "runtime-v2-paths.mjs"]) {
    fs.copyFileSync(new URL("../scripts/" + name, import.meta.url), path.join(scripts, name));
  }
  fs.writeFileSync(path.join(bin, process.platform === "win32" ? "cli-proxy-api.exe" : "cli-proxy-api"), "");
  const config = path.join(home, "config.yaml");
  const original = 'host: "127.0.0.1"\nport: 8300\n';
  fs.writeFileSync(config, original);
  const preload = path.join(dir, "fault.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import cp from "node:child_process";
    import { EventEmitter } from "node:events";
    import { syncBuiltinESMExports } from "node:module";
    const write = fs.writeFileSync;
    const rename = fs.renameSync;
    fs.writeFileSync = (file, data, options) => {
      if (process.env.QA_CONFIG_FAULT === "write" && String(data).includes("request-retry: 0")) {
        write(file, "partial", options);
        throw Object.assign(new Error("test disk full"), {code:"ENOSPC"});
      }
      return write(file, data, options);
    };
    let first = true;
    const unlockAt = Date.now() + 550;
    fs.renameSync = (from, to) => {
      if (to === process.env.QA_CONFIG_FILE && (process.env.QA_CONFIG_FAULT === "locked" ||
          (process.env.QA_CONFIG_FAULT === "slow-reader" && Date.now() < unlockAt) ||
          (process.env.QA_CONFIG_FAULT === "rename" && first))) {
        first = false;
        process.stderr.write("test sharing violation\\n");
        throw Object.assign(new Error("test sharing violation"), {code:"EBUSY"});
      }
      return rename(from, to);
    };
    cp.spawn = () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    };
    syncBuiltinESMExports();
  `);
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href,
    path.join(scripts, "runtime-v2-cliproxy-service.mjs"), "--port", "8317"], {
    env: { ...process.env, BREADBOARD_DATA_DIR: data, CLIPROXY_API_KEY: "fixture-api",
      CLIPROXY_MANAGEMENT_KEY: "fixture-management", QA_CONFIG_FAULT: fault, QA_CONFIG_FILE: config },
    encoding: "utf8", windowsHide: true, timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.deepEqual(fs.readdirSync(home).sort(), ["auth", "config.yaml"]);
  return { result, current: fs.readFileSync(config, "utf8"), original };
}

test("an interrupted packaged proxy config write preserves the previous generation", t => {
  const { result, current, original } = runPackagedLauncher(t, "write");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /test disk full/u);
  assert.equal(current, original);
});

test("the packaged proxy starts after a transient sharing violation publishing its config", t => {
  const { result, current } = runPackagedLauncher(t, "rename");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /test sharing violation/u);
  assert.match(current, /^port: 8317$/mu);
});

test("a persistent lock leaves the previous proxy config available for a later retry", t => {
  const { result, current, original } = runPackagedLauncher(t, "locked");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /test sharing violation/u);
  assert.equal(current, original);
});

test("a reader can keep the earlier proxy config open for half a second during startup", t => {
  const { result, current } = runPackagedLauncher(t, "slow-reader");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /test sharing violation/u);
  assert.match(current, /^port: 8317$/mu);
});
