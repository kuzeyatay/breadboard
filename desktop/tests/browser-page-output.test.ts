import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runElectronFixture } from "./helpers/run-electron-fixture";

test("Save Page As keeps a background website alive through a real Electron save", { timeout: 35_000 }, async () => {
  const desktop = path.resolve(__dirname, "../..");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bb-page-output-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  try {
    const result = await runElectronFixture(require("electron") as string, [
      path.join(desktop, "tests/fixtures/browser-page-output.cjs"),
      path.resolve(__dirname, "../src/main/tab-manager.js"), scratch,
    ], desktop, env, 25_000);
    assert.equal(result.error, undefined, `${result.error?.message}\n${result.output}`);
    assert.equal(result.status, 0, result.output);
  } finally {
    assert.equal(path.dirname(path.resolve(scratch)), path.resolve(os.tmpdir()));
    assert(path.basename(scratch).startsWith("bb-page-output-"));
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
