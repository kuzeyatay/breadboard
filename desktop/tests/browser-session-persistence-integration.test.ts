import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import type { Session } from "electron";
import { restoreBrowserSession, flushBrowserSession } from "../src/main/browser-session-persistence";
import { runElectronFixture } from "./helpers/run-electron-fixture";

test("a stalled Chromium cookie read or flush releases startup and shutdown and permits later writes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-stalled-cookies-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let blockedRead = true;
  let blockedFlush = true;
  let writes = 0;
  const cookies = Object.assign(new EventEmitter(), {
    get: () => blockedRead ? new Promise<never>(() => {}) : Promise.resolve([]),
    flushStore: () => blockedFlush ? new Promise<never>(() => {}) : Promise.resolve(),
  });
  const browser = { isPersistent: () => true, storagePath: dir, cookies, flushStorageData() { writes++; } } as unknown as Session;
  const logs: string[] = [];
  const startup = restoreBrowserSession(browser, message => logs.push(message));
  await setImmediate();
  t.mock.timers.tick(10_000);
  await startup;
  assert.equal(cookies.listenerCount("changed"), 1);
  assert.ok(logs.some(message => message.includes("could not be initialized")));
  blockedRead = false;
  const shutdown = assert.rejects(flushBrowserSession(browser), /did not respond/);
  await setImmediate();
  t.mock.timers.tick(10_000);
  await shutdown;
  blockedFlush = false;
  await flushBrowserSession(browser);
  assert.equal(writes, 2);
});

test("browser session cookies survive process restarts with encryption, scope, logout and expiry intact", async () => {
  const desktop = path.resolve(__dirname, "../..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cookie-restart-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  try {
    for (const phase of ["save", "restore", "signed-out", "cleared", "corrupt", "checkpoint-recovery"]) {
      fs.rmSync(path.join(dir, "passed.json"), { force: true });
      if (phase === "save") {
        const run = spawnSync(require("electron") as string,
          [path.join(desktop, "tests/fixtures/browser-session-persistence.cjs"), phase, dir],
          { cwd: desktop, env, encoding: "utf8", windowsHide: true, timeout: 30_000 });
        assert.equal(run.error, undefined, run.error?.message);
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "passed.json"), "utf8")).passed, true);
        continue;
      }
      const run = await runElectronFixture(require("electron") as string,
        [path.join(desktop, "tests/fixtures/browser-session-persistence.cjs"), phase, dir], desktop, env, 30_000);
      assert.equal(run.error, undefined, `${phase}: ${run.error?.message}\n${run.output}`);
      assert.equal(run.status, 0, `${phase}: ${run.output}`);
    }
  } finally {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
