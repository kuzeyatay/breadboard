import { buildBrowserTransport } from "./helpers/browser-transport";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runElectronFixture } from "./helpers/run-electron-fixture";
import * as fs from "node:fs";
import * as path from "node:path";

test("voice reads the active app and browser, captures pixels, follows tabs and revokes access on close", async () => {
  const desktop = path.resolve(__dirname, "../..");
  const temporaryRoot = path.join(desktop, ".tmp-voice-context-tests");
  fs.mkdirSync(temporaryRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(temporaryRoot, "bb-voice-context-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    await buildBrowserTransport(desktop, dir, env);
    const result = await runElectronFixture(require("electron") as string,
      [path.join(desktop, "tests/fixtures/voice-screen-context.cjs"), dir], desktop, env, 60_000);
    assert.equal(result.error, undefined, `${result.error?.message}\n${result.output}`);
    assert.equal(result.status, 0, result.output);
  } finally {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(temporaryRoot));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
