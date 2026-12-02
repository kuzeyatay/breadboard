import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { AppLifecycle } from "../src/main/app-lifecycle";
import * as compaction from "../src/main/storage-compaction";

const desktopRoot = path.resolve(__dirname, "..", "..");
const source = fs.readFileSync(
  path.join(desktopRoot, "src", "main", "app-lifecycle.ts"),
  "utf8",
);

test("an initial startup failure recovers automatically after the old root exits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: string[] = [];
  let confirmExit!: (result: { exited: boolean }) => void;
  const oldRootExit = new Promise<{ exited: boolean }>((resolve) => { confirmExit = resolve; });
  const replacement = {
    state: "idle",
    async start() {
      events.push("replacement-start");
      this.state = "ready";
      return { dashboardUrl: "http://127.0.0.1:43122/" };
    },
    async status() { return {}; },
  };
  // Exercise the lifecycle methods with fake process/window boundaries,
  // without installing Electron's global rejection handler or launching it.
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    runtime: {
      state: "failed",
      async start() { throw new Error("Runtime closed stdout before a ready handshake."); },
      stop() { events.push("stop-old-root"); return oldRootExit; },
      snapshot() { return null; },
    },
    quitting: false,
    runtimeStopped: false,
    runtimeRestartInFlight: null,
    runtimeRootRetryTimer: null,
    runtimeRootStabilityTimer: null,
    runtimeStatusTimer: null,
    runtimeRootRetryAttempt: 0,
    logs: { forService: () => ({ write() {}, readTail: () => [] }) },
    windows: {
      sendToRenderer() {},
      tabs: { setNewTabUrl() {}, setAuthenticationUrl() {}, setBrowserUrl() {} },
    },
    createRuntimeProcess() { events.push("create-replacement"); return replacement; },
    allowDashboardOrigin() {},
    startVoiceCompanion() {},
    startRuntimeStatusPolling() {},
    async applyRuntimeSnapshot() { events.push("dashboard-ready"); },
  }) as {
    startRuntime(): Promise<void>;
    clearScheduledRuntimeRootRetry(): void;
    runtimeRootRetryTimer: NodeJS.Timeout | null;
    runtimeRootRetryAttempt: number;
    startupState: { phase: string };
    quitting: boolean;
  };
  t.after(() => lifecycle.clearScheduledRuntimeRootRetry());

  await lifecycle.startRuntime();
  assert.equal(lifecycle.startupState.phase, "failed");
  assert.ok(lifecycle.runtimeRootRetryTimer, "first-launch failures must schedule recovery");
  assert.equal(lifecycle.runtimeRootRetryAttempt, 1);
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(events, ["stop-old-root"], "a replacement must await the old root's exit");

  confirmExit({ exited: true });
  await setImmediate();
  assert.deepEqual(events, [
    "stop-old-root", "create-replacement", "replacement-start", "dashboard-ready",
  ]);
  assert.equal(lifecycle.runtimeRootRetryTimer, null);
});

test("startup failure during quit does not schedule another runtime", async () => {
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    runtime: { async start() { throw new Error("startup interrupted"); } },
    quitting: true,
    runtimeRootRetryTimer: null,
    logs: { forService: () => ({ write() {} }) },
    setStartupState() {},
    failRuntimeStartup() {},
  }) as { startRuntime(): Promise<void>; runtimeRootRetryTimer: NodeJS.Timeout | null };
  await lifecycle.startRuntime();
  assert.equal(lifecycle.runtimeRootRetryTimer, null);
});

for (const interruption of ["status", "window"]) {
  test(`a temporary first ${interruption} failure retries the dashboard on the same runtime`, async t => {
    let statusCalls = 0;
    let shows = 0;
    const snapshot = { acceptingWork: true, services: [] };
    const runtime = {
      state: "ready",
      async start() { return { dashboardUrl: "http://127.0.0.1:43122/" }; },
      async status() {
        if (++statusCalls === 1 && interruption === "status") throw new Error("temporary control read failure");
        return snapshot;
      },
      snapshot: () => snapshot,
    };
    const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
      runtime, runtimeRootRetryAttempt: 0,
      logs: { forService: () => ({ write() {}, readTail: () => [] }) },
      windows: {
        sendToRenderer() {},
        tabs: { setNewTabUrl() {}, setAuthenticationUrl() {}, setBrowserUrl() {} },
        async showDashboard() {
          if (++shows === 1 && interruption === "window") throw new Error("temporarily unavailable window");
        },
      },
      allowDashboardOrigin() {}, startVoiceCompanion() {},
    });
    t.after(() => {
      lifecycle.stopRuntimeStatusPolling();
      lifecycle.clearScheduledRuntimeRootRetry();
      lifecycle.clearRuntimeRootStabilityTimer();
    });
    await lifecycle.startRuntime();
    assert.ok(lifecycle.runtimeStatusTimer);
    assert.ok(!lifecycle.runtimeRootRetryTimer, "a ready runtime was scheduled for replacement");
    await lifecycle.refreshRuntimeStatus();
    assert.equal(lifecycle.dashboardShown, true);
    assert.equal(lifecycle.startupState.phase, "ready");
  });
}

test("a retired runtime waiting on its welcome screen cannot block or undo the replacement dashboard", async t => {
  const firstUrl = "http://127.0.0.1:43121/";
  const nextUrl = "http://127.0.0.1:43122/";
  const root = (id: string) => ({
    state: "ready",
    async status() { return { acceptingWork: true, services: [{ id, state: "ready" }] }; },
  });
  let release!: () => void;
  const oldWindow = new Promise<void>((_, reject) => { release = () => reject(new Error("superseded")); });
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    runtime: root("first"), runtimeDashboardUrl: firstUrl,
    logs: { forService: () => ({ write() {} }) },
    windows: { sendToRenderer() {}, async showDashboard(url: string) { if (url === firstUrl) await oldWindow; } },
  });
  t.after(() => lifecycle.clearRuntimeRootStabilityTimer());
  const retired = lifecycle.refreshRuntimeStatus();
  await setImmediate();
  lifecycle.runtime = root("replacement");
  lifecycle.runtimeDashboardUrl = nextUrl;
  lifecycle.dashboardShown = false;
  try {
    await lifecycle.refreshRuntimeStatus();
    assert.equal(lifecycle.dashboardShown, true);
    assert.match(lifecycle.lastRuntimeStatusSignature, /replacement/);
  } finally { release(); await retired; }
  assert.equal(lifecycle.dashboardShown, true);
  assert.match(lifecycle.lastRuntimeStatusSignature, /replacement/);
});

test("root recovery remains scheduled when the startup window cannot open", async t => {
  const messages: string[] = [];
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    runtime: { snapshot: () => null }, runtimeRootRetryAttempt: 0,
    logs: { forService: () => ({ write: (line: string) => messages.push(line), readTail: () => [] }) },
    windows: {
      sendToRenderer() {},
      async showStartupScreen() { throw new Error("startup page unavailable"); },
    },
  });
  t.after(() => lifecycle.clearScheduledRuntimeRootRetry());
  lifecycle.handleUnexpectedRuntimeExit({ code: 70, signal: null });
  await setImmediate();
  assert.equal(lifecycle.runtimeRootRetryAttempt, 1);
  assert.ok(lifecycle.runtimeRootRetryTimer);
  assert.match(messages.join("\n"), /startup page unavailable/);
  lifecycle.clearScheduledRuntimeRootRetry();
  lifecycle.windows = null;
  lifecycle.handleUnexpectedRuntimeExit({ code: 70, signal: null });
  assert.ok(lifecycle.runtimeRootRetryTimer);
});

test("quitting during a retry never spawns a replacement after the old root exits", async () => {
  let finishStop!: (result: { exited: boolean }) => void;
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    quitting: false,
    runtime: { stop: () => new Promise(resolve => { finishStop = resolve; }) },
    windows: {tabs: {setNewTabUrl() {}, setBrowserUrl() {}}},
    createRuntimeProcess() { assert.fail("spawned a replacement during quit"); },
  });
  const retry = lifecycle.retryRuntimeRoot();
  lifecycle.quitting = true;
  finishStop({ exited: true });
  assert.equal(await retry, false);
  assert.ok(!lifecycle.runtimeRootRetryTimer);
});

test("a startup handshake delivered during quit leaves the dashboard and voice companion closed", async () => {
  let finishStart!: (snapshot: { dashboardUrl: string }) => void;
  const failures: string[] = [];
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    runtime: { start: () => new Promise(resolve => { finishStart = resolve; }) },
    quitting: false, runtimeDashboardUrl: null,
    setStartupState() {}, logs: { forService: () => ({write() {}}) },
    failRuntimeStartup(reason: string) { failures.push(reason); },
  });
  const starting = lifecycle.startRuntime();
  lifecycle.quitting = true;
  finishStart({ dashboardUrl: "http://127.0.0.1:43122/" });
  await starting;
  assert.equal(lifecycle.runtimeDashboardUrl, null);
  assert.deepEqual(failures, []);
});

test("a runtime loss while storage maintenance owns the restart lock still schedules recovery", async t => {
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    paths: {}, runtime: { state: "ready" }, quitting: false,
    runtimeRestartInFlight: null, runtimeRootRetryAttempt: 0,
  });
  t.after(() => lifecycle.clearScheduledRuntimeRootRetry());
  t.mock.method(compaction, "runRequestedStorageCompaction", async () => {
    await setImmediate();
    lifecycle.runtime.state = "failed";
    lifecycle.scheduleRuntimeRootRetry();
    assert.ok(!lifecycle.runtimeRootRetryTimer, "maintenance still owns this root");
  });
  await lifecycle.runStorageCompaction();
  assert.ok(lifecycle.runtimeRootRetryTimer);
  assert.equal(lifecycle.runtimeRootRetryAttempt, 1);
});

test("a failed Runtime root is retried before service-snapshot validation", () => {
  assert.match(source, /export const RUNTIME_ROOT_RETRY_ID = "desktop-runtime";/);
  assert.match(
    source,
    /serviceId === RUNTIME_ROOT_RETRY_ID[\s\S]{0,220}return this\.retryRuntimeRoot\(\);[\s\S]{0,700}const snapshot = await runtime\.status\(\)\.catch\(\(\) => runtime\.snapshot\(\)\);/,
  );
  assert.match(
    source,
    /failure: \{\s*serviceId: RUNTIME_ROOT_RETRY_ID,\s*displayName: "Breadboard Runtime"/,
  );
});

test("Runtime root retry replaces the single-use process only after exit", () => {
  assert.match(source, /if \(this\.runtimeRestartInFlight\) return this\.runtimeRestartInFlight;/);
  assert.match(
    source,
    /const stopped = await previousRuntime\.stop\(\);[\s\S]{0,420}if \(!stopped\.exited\)[\s\S]{0,900}this\.runtime = this\.createRuntimeProcess\(\);[\s\S]{0,120}await this\.startRuntime\(\);/,
  );
  assert.match(
    source,
    /this\.allowedOrigins\.origins\.delete\(new URL\(this\.runtimeDashboardUrl\)\.origin\);/,
  );
});

test("an unexpected Runtime root exit schedules bounded automatic recovery", () => {
  assert.match(
    source,
    /export const RUNTIME_ROOT_AUTO_RETRY_DELAYS_MS = Object\.freeze\(\[\s*1_000,\s*2_000,\s*5_000,\s*10_000,\s*30_000,/,
  );
  assert.match(
    source,
    /private handleUnexpectedRuntimeExit[\s\S]{0,1800}this\.scheduleRuntimeRootRetry\(\);/,
  );
  assert.match(
    source,
    /private scheduleRuntimeRootRetry[\s\S]{0,2500}void this\.retryRuntimeRoot\(\);/,
  );
  assert.match(
    source,
    /this\.runtimeRootRetryAttempt = 0;[\s\S]{0,300}Runtime recovery is stable; retry backoff reset/,
  );
});

test("quitting cancels pending Runtime recovery timers", () => {
  const quitHandler = source.match(
    /app\.on\("before-quit", \(event\) => \{([\s\S]*?)\n    \}\);/,
  )?.[1];
  assert.ok(quitHandler, "the desktop must install its quit handler");
  assert.match(
    quitHandler,
    /this\.quitting = true;[\s\S]{0,160}this\.clearScheduledRuntimeRootRetry\(\);\s*this\.clearRuntimeRootStabilityTimer\(\);/,
  );
});

test("a service failure after the dashboard is shown keeps the open window", async () => {
  let startupScreens = 0;
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    dashboardShown: true,
    lastRuntimeStatusSignature: null,
    logs: { forService: () => ({ write() {}, readTail: () => [] }) },
    runtimeServices: () => [],
    windows: { sendToRenderer() {}, async showStartupScreen() { startupScreens++; } },
  }) as { applyRuntimeSnapshot(s: unknown): Promise<void>; dashboardShown: boolean };
  await lifecycle.applyRuntimeSnapshot({
    acceptingWork: false,
    services: [{ id: "dashboard", displayName: "Workspace", required: true, startupPolicy: "eager", state: "resource-blocked" }],
  });
  assert.equal(startupScreens, 0);
  assert.equal(lifecycle.dashboardShown, true);
});
