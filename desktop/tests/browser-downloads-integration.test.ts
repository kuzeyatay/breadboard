import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runElectronFixture } from "./helpers/run-electron-fixture";

test("attachment navigation leaves the current page ready and stops the shell progress bar", async () => {
  const desktop = path.resolve(__dirname, "../..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-download-navigation-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  try {
    const result = await runElectronFixture(require("electron") as string,
      [path.join(desktop, "tests/fixtures/browser-download-navigation.cjs"), dir], desktop, env, 30_000);
    assert.equal(result.error, undefined, `${result.error?.message}\n${result.output}`);
    assert.equal(result.status, 0, result.output);
  } finally {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("real browser downloads, panel actions and interrupted downloads survive Electron restarts", () => {
  const desktop = path.resolve(__dirname, "../..");
  const fixture = path.join(desktop, "tests/fixtures/browser-downloads.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-downloads-restart-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    for (const phase of ["save", "restore", "cleared"]) {
      const run = spawnSync(require("electron") as string, [fixture, dir, phase], {
        cwd: desktop, env, encoding: "utf8", windowsHide: true, timeout: 45_000,
      });
      assert.equal(run.error, undefined, `${phase}: ${run.error?.message}`);
      assert.equal(run.status, 0, `${phase}: ${run.stdout}\n${run.stderr}`);
    }
  } finally {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
