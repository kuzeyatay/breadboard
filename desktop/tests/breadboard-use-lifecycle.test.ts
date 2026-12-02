import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BreadboardUseBridge } from "../src/main/breadboard-use";
import { ScreenRecordingManager } from "../src/main/screen-recording";
import type { TabManager } from "../src/main/tab-manager";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-use-lifecycle-"));
  const bridge = new BreadboardUseBridge({
    tabs: { automationTabOwners: () => [] } as unknown as TabManager,
    dataRoot: root, dashboardUrl: () => null,
  });
  t.after(async () => {
    await bridge.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return { bridge, receipt: path.join(root, "breadboard-use.json") };
}

test("a bridge publication failure releases its port and retries without failing desktop startup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const {bridge, receipt} = fixture(t);
  const listen = t.mock.method(http.Server.prototype, "listen");
  const start = t.mock.method(bridge, "start");
  fs.mkdirSync(receipt);

  await bridge.start();
  assert.equal(listen.mock.calls[0]?.result?.listening, false);
  assert.deepEqual(fs.readdirSync(path.dirname(receipt)), [path.basename(receipt)]);
  fs.rmdirSync(receipt);
  t.mock.timers.tick(30_000);
  assert.equal(start.mock.callCount(), 2);
  await start.mock.calls[1]?.result;
  assert.ok(fs.statSync(receipt).isFile());
  assert.equal(listen.mock.calls[1]?.result?.listening, true);
});

test("run release waits for the recorder and lets its caller retry failed cleanup", async t => {
  const tabsClosed: string[] = [];
  const tabs = {
    closeAutomationTabs: (owner: string) => tabsClosed.push(owner),
    breadboardUseTargets: () => [],
  } as unknown as TabManager;
  const bridge = new BreadboardUseBridge({tabs, dataRoot: "unused", dashboardUrl: () => null});
  const owner = JSON.stringify(["session", "run"]);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const release = t.mock.method(ScreenRecordingManager.prototype, "release", () => pending);
  let acknowledged = false;
  const result = bridge.execute({ action: "release_run" }, "session", "run").then(value => {
    acknowledged = true;
    return value;
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(tabsClosed, [owner]);
  assert.equal(acknowledged, false);
  finish();
  assert.deepEqual(await result, { released: true });

  release.mock.mockImplementation(async () => { throw new Error("recording cleanup interrupted"); });
  await assert.rejects(bridge.execute({action: "release_run"}, "session", "run"), /cleanup interrupted/);
  release.mock.mockImplementation(async () => {});
  assert.deepEqual(await bridge.execute({action: "release_run"}, "session", "run"), {released: true});
});

test("a failed bridge listener is isolated and closing the app cancels its retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const {bridge, receipt} = fixture(t);
  const listen = t.mock.method(http.Server.prototype, "listen");
  await bridge.start();
  const server = listen.mock.calls[0]?.result;
  assert.ok(server?.listening);
  server.emit("error", new Error("local listener failed"));
  assert.equal(server.listening, false);
  assert.equal(fs.existsSync(receipt), false);
  await bridge.close();
  t.mock.timers.tick(30_000);
  assert.equal(listen.mock.callCount(), 1);
});
