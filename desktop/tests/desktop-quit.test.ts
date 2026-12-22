import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

// Exercise Electron's synchronous before-quit veto with the real async drain,
// without starting a desktop or letting the test install process exit handlers.
const events: string[] = [];
const app = Object.assign(new EventEmitter(), {
  quit() {
    let prevented = false;
    app.emit("before-quit", { preventDefault() { prevented = true; } });
    if (!prevented) events.push("exit");
  },
  relaunch({ args }: { args: string[] }) { events.push("relaunch " + args.join(" ")); },
});
const dialog = { showErrorBox(_title: string, reason: string) { events.push(reason); } };
const electron = require("electron");
const cache = require.cache[require.resolve("electron")]!;
const { AppLifecycle, observeTabMemoryPressure } = (() => {
  cache.exports = { app, dialog };
  try { return {
    ...require("../src/main/app-lifecycle") as typeof import("../src/main/app-lifecycle"),
    ...require("../src/main/tab-memory-pressure") as typeof import("../src/main/tab-memory-pressure"),
  }; }
  finally { cache.exports = electron; }
})();

function setup(t: TestContext) {
  events.length = 0;
  t.after(() => { app.removeAllListeners(); });
  const life = Object.assign(Object.create(AppLifecycle.prototype), {
    quitting: false, runtimeStopped: false, managedRuntimeEnabled: true,
    devInstanceLockRepoRoot: null, runtimeDashboardUrl: "http://127.0.0.1:39123/",
    paths: { mode: "packaged" }, logs: { forService: () => ({ write() {} }), closeAll() {} },
    memorySaver: { launchArgs: () => ["--original"] },
    confirmQuitDuringLearn: () => true,
    runtime: { state: "ready", async stop() { this.state = "stopped"; events.push("stop"); return { exited: true }; } },
    windows: {
      consumeMainWindowCloseRequest() {},
      tabs: {
        freezeSession() { events.push("freeze"); }, prepareForQuit() {},
        resumeSessionAfterFailedQuit() { events.push("resume"); },
        codeDock: { async close() {} }, detachViewsForQuit() {},
      },
    },
    browserDownloads: { prepareForQuit() { events.push("interrupt downloads"); } },
    scheduleRuntimeRootRetry() { events.push("retry"); },
    startRuntimeStatusPolling() { events.push("poll"); },
    startVoiceCompanion() { events.push("voice"); },
  });
  const on = t.mock.method(process, "on", () => process);
  try { life.registerExitGuards(); } finally { on.mock.restore(); }
  return life;
}

test("declining Quit keeps tab memory pressure monitoring until actual exit", async t => {
  const life = setup(t);
  life.confirmQuitDuringLearn = () => false;
  t.mock.timers.enable({ apis: ["setInterval"] });
  let free = 4096;
  const before = Object.getOwnPropertyDescriptor(process, "getSystemMemoryInfo");
  Object.defineProperty(process, "getSystemMemoryInfo", {
    configurable: true, value: () => ({ free: free * 1024, total: 16 * 1024 * 1024 }),
  });
  t.after(() => {
    if (before) Object.defineProperty(process, "getSystemMemoryInfo", before);
    else Reflect.deleteProperty(process, "getSystemMemoryInfo");
  });
  const changes: string[] = [];
  const stop = observeTabMemoryPressure(state => changes.push(state));
  t.after(stop);
  await setImmediate();
  app.quit();
  assert.equal(life.quitting, false);
  free = 128;
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.deepEqual(changes, ["emergency"]);
  app.emit("will-quit");
  free = 4096;
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.deepEqual(changes, ["emergency"]);
});

test("a declined restart cannot cause a later normal quit to relaunch Breadboard", async t => {
  const life = setup(t);
  life.confirmQuitDuringLearn = () => false;
  assert.equal(await life.restartApplication(), false);
  assert.deepEqual(events, []);
  life.confirmQuitDuringLearn = () => true;
  app.quit();
  await setImmediate();
  await setImmediate();
  assert.deepEqual(events, ["freeze", "stop", "interrupt downloads", "exit"]);
});

test("synchronous session save and recovery errors leave the live Runtime monitored", async t => {
  const life = setup(t);
  life.windows.tabs.freezeSession = () => { throw new Error("session save failed"); };
  life.windows.tabs.resumeSessionAfterFailedQuit = () => { throw new Error("view destroyed"); };
  app.quit();
  await setImmediate();
  assert.equal(life.quitting, false);
  assert.equal(life.runtimeStopped, false);
  assert.ok(events.includes("poll"));
  assert.ok(events.includes("Error: session save failed"));
  assert.ok(!events.includes("stop"));
  assert.ok(!events.includes("interrupt downloads"));
  assert.ok(!events.includes("retry"));
});

test("a rejected helper drain keeps the checkout, resumes services and permits a fresh restart", async t => {
  const life = setup(t);
  life.releaseCheckout = () => { events.push("release"); };
  life.screenTime = {
    close() { throw new Error("helper failed"); },
    resumeAfterFailedQuit() { events.push("screen time"); },
  };
  life.siteLocks = { close() {}, start() { events.push("site locks"); } };
  life.breadboardUse = { close() {} };
  life.startBreadboardUse = () => { events.push("bridge"); };
  await life.restartApplication();
  await setImmediate();
  assert.deepEqual(events, ["freeze", "stop", "resume", "site locks", "screen time", "bridge", "retry", "Error: helper failed"]);
  assert.equal(life.appRestartInFlight, null);
  assert.equal(life.quitting, false);

  let finish!: () => void;
  life.screenTime.close = () => new Promise<void>(resolve => { finish = resolve; });
  const first = life.restartApplication();
  assert.equal(life.restartApplication(), first);
  assert.equal(await first, true);
  await setImmediate();
  assert.ok(!events.some(event => event.startsWith("relaunch")));
  finish();
  await setImmediate();
  await setImmediate();
  assert.deepEqual(events.slice(-4), ["relaunch --original", "release", "interrupt downloads", "exit"]);
});

test("a failed relaunch can recover, while errors after a committed quit cannot strand detached views", async t => {
  const life = setup(t);
  const relaunch = t.mock.method(app, "relaunch", () => { throw new Error("launch failed"); });
  await life.restartApplication();
  await setImmediate();
  assert.equal(life.quitting, false);
  assert.equal(life.runtimeStopped, false);
  assert.deepEqual(events, ["freeze", "stop", "resume", "retry", "Error: launch failed"]);
  relaunch.mock.restore();
  life.logs.closeAll = () => { throw new Error("log closed"); };
  life.browserDownloads.prepareForQuit = () => { throw new Error("view destroyed"); };
  app.quit();
  await setImmediate();
  await setImmediate();
  assert.equal(life.runtimeStopped, true);
  assert.deepEqual(events.slice(-3), ["freeze", "stop", "exit"]);
});
