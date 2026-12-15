import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

test("the desktop address bar opens a Windows path in the local viewer and keeps it out of search",
  { skip: process.platform !== "win32" }, async t => {
    const desktop = path.resolve(__dirname, "../..");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-document-address-"));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_TEST_CONTEXT;
    t.after(async () => {
      assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    });
    const run = spawnSync(require("electron") as string,
      [path.join(desktop, "tests/fixtures/local-document-address.cjs"), dir],
      { cwd: desktop, env, windowsHide: true, encoding: "utf8", timeout: 90_000 });
    assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(fs.existsSync(path.join(dir, "passed.json")), "the file selection assertions completed");
  });
