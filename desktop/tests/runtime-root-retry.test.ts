import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { AppLifecycle } from "../src/main/app-lifecycle";
import { runtimeInitialStartupTimeoutMs } from "../src/main/runtime-startup-timeout";
import * as compaction from "../src/main/storage-compaction";
import { DEV_INSTANCE_LOCK_RELATIVE } from "../src/main/dev-instance-lock";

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

test("missing and damaged service manifests recover after repair without restarting the desktop", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-manifest-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "runtime-v2", "manifests");
  fs.mkdirSync(dir, { recursive: true });
  const manifest = path.join(dir, "services.json");
  let starts = 0;
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    managedRuntimeEnabled: true, runtimeRootRetryAttempt: 0,
    logs: { forService: () => ({ write() {}, readTail: () => [] }) },
    windows: { sendToRenderer() {} },
    createRuntimeProcess() {
      runtimeInitialStartupTimeoutMs(root, "packaged");
      starts++;
      return { state: "ready" };
    },
    async startRuntime() {},
  });
  t.after(() => lifecycle.clearScheduledRuntimeRootRetry());
  assert.equal(await lifecycle.startManagedRuntime(), false);
  assert.match(lifecycle.startupState.failure.reason, /services\.json/);
  assert.ok(lifecycle.runtimeRootRetryTimer);
  fs.writeFileSync(manifest, '{"interrupted":');
  assert.equal(await lifecycle.retryRuntimeRoot(), false);
  assert.match(lifecycle.startupState.failure.reason, /invalid JSON/);
  fs.copyFileSync(path.join(desktopRoot, "runtime-v2", "manifests", "services.json"), manifest);
  const [first, second] = await Promise.all([lifecycle.retryRuntimeRoot(), lifecycle.retryRuntimeRoot()]);
  assert.ok(first && second);
  assert.equal(starts, 1);
  assert.equal(lifecycle.runtimeRootRetryTimer, null);
});

test("desktop Retry rechecks launch settings and reuses an in-flight data-folder recovery", async t => {
  const previous = process.env.BREADBOARD_DESKTOP_ATTACH_DASHBOARD_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.BREADBOARD_DESKTOP_ATTACH_DASHBOARD_URL;
    else process.env.BREADBOARD_DESKTOP_ATTACH_DASHBOARD_URL = previous;
  });
  let release!: () => void;
  let preparations = 0;
  const shown: string[] = [];
  const life = Object.assign(Object.create(AppLifecycle.prototype), {
    paths: { mode: "packaged" }, logs: { forService: () => ({ write() {}, readTail: () => [] }) },
    windows: { sendToRenderer() {}, tabs: { setNewTabUrl() {}, setAuthenticationUrl() {}, setBrowserUrl() {} },
      async showDashboard(url: string) { shown.push(url); } },
    allowDashboardOrigin() {}, startVoiceCompanion() {},
    async prepareDataLayer() {
      if (++preparations === 1) throw new Error("Data temporarily unavailable");
      await new Promise<void>(resolve => { release = resolve; });
    },
  });
  process.env.BREADBOARD_DESKTOP_ATTACH_DASHBOARD_URL = "invalid value";
  assert.equal(await life.startDesktop(), false);
  assert.equal(life.startupState.failure.serviceId, "desktop");
  assert.equal(preparations, 0);
  process.env.BREADBOARD_DESKTOP_ATTACH_DASHBOARD_URL = "http://[::1]:4000/dashboard";
  assert.equal(await life.startDesktop(), false);
  assert.match(life.startupState.failure.reason, /Data temporarily unavailable/);
  assert.equal(await life.retryRuntimeRoot(), false);
  const first = life.startDesktop();
  const second = life.startDesktop();
  assert.equal(first, second);
  release();
  assert.equal(await first, true);
  assert.deepEqual(shown, ["http://[::1]:4000/dashboard"]);
  assert.equal(preparations, 2);
  assert.equal(life.runtime, undefined);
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

test("persistent startup status failures offer Retry, recover on the next good poll and leave an open window alone", async () => {
  let available = false;
  let shown = 0;
  const snapshot = { acceptingWork: true, services: [] };
  const runtime = {
    state: "ready",
    async status() {
      if (!available) throw new Error("private diagnostic detail");
      return snapshot;
    },
    snapshot: () => snapshot,
  };
  const phases: string[] = [];
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    runtime, runtimeDashboardUrl: "http://127.0.0.1:41235/", dashboardShown: false,
    startupState: { phase: "starting" }, lastRuntimeStatusSignature: null,
    runtimeRootRetryAttempt: 0,
    logs: { forService: () => ({ write() {}, readTail: () => [] }) },
    windows: {
      sendToRenderer(_channel: string, value: { phase: string }) { phases.push(value.phase); },
      async showDashboard() { shown++; },
    },
  });
  for (let i = 0; i < 2; i++) await lifecycle.refreshRuntimeStatus();
  assert.deepEqual(phases, []);
  await lifecycle.refreshRuntimeStatus();
  assert.equal(lifecycle.startupState.failure.serviceId, "desktop-runtime");
  assert.doesNotMatch(lifecycle.startupState.failure.reason, /private diagnostic detail/);
  await lifecycle.refreshRuntimeStatus();
  assert.deepEqual(phases, ["failed"]);
  assert.ok(!lifecycle.runtimeRootRetryTimer);
  available = true;
  await lifecycle.refreshRuntimeStatus();
  assert.equal(shown, 1);
  assert.equal(lifecycle.startupState.failure, undefined);
  available = false;
  for (let i = 0; i < 4; i++) await lifecycle.refreshRuntimeStatus();
  assert.deepEqual(phases, ["failed", "ready"]);
  assert.equal(lifecycle.runtime, runtime);
  assert.ok(!lifecycle.runtimeRootRetryTimer);
});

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
    /const stopped = await previousRuntime\.stop\(\);[\s\S]{0,420}if \(!stopped\.exited\)[\s\S]{0,900}return this\.startManagedRuntime\(\);/,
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

test("desktop quit keeps the checkout claim until it observes the same runtime exit", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-shutdown-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claim = path.join(root, DEV_INSTANCE_LOCK_RELATIVE);
  fs.mkdirSync(path.dirname(claim));
  fs.writeFileSync(claim, JSON.stringify({
    owner: "desktop", pid: process.pid, checkout: root, startedAt: new Date().toISOString(),
  }));
  const messages: string[] = [];
  let exited = false;
  const life = Object.assign(Object.create(AppLifecycle.prototype), {
    devInstanceLockRepoRoot: root,
    logs: { forService: () => ({ write: (message: string) => messages.push(message) }), closeAll() {} },
    runtime: { async stop() { return { exited }; }, terminateNow() {} },
  });
  await assert.rejects(life.shutdownRuntime(), /exit/i);
  assert.ok(fs.existsSync(claim));
  assert.equal(messages.includes("[desktop] Runtime stopped"), false);
  exited = true;
  await life.shutdownRuntime();
  assert.equal(fs.existsSync(claim), false);
  assert.ok(messages.includes("[desktop] Runtime stopped"));
});

test("desktop quit records the difference between a force attempt and a nonclean exit", async () => {
  for (const forced of [true, false]) {
    const messages: string[] = [];
    const life = Object.assign(Object.create(AppLifecycle.prototype), {
      runtime: { async stop() { return { exited: true, graceful: false, forced }; } },
      devInstanceLockRepoRoot: null,
      logs: { forService: () => ({ write: (line: string) => messages.push(line) }) },
    });
    await life.shutdownRuntime();
    assert.ok(messages.includes(forced
      ? "[desktop] Attempted forced termination of the runtime during shutdown"
      : "[desktop] Runtime exited without a clean shutdown"));
    assert.ok(messages.includes("[desktop] Runtime stopped"));
  }
});

test("desktop quit waits for every admitted cleanup even when one fails synchronously", async () => {
  const events: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const life = Object.assign(Object.create(AppLifecycle.prototype), {
    windows: { tabs: { codeDock: { async close() { events.push("editor detached"); } } } },
    screenTime: { close() { events.push("screen time"); throw new Error("storage"); } },
    siteLocks: { close() { events.push("site locks"); } },
    async shutdownRuntime() { events.push("runtime stopping"); await pending; events.push("runtime exited"); },
  });
  const result = assert.rejects(life.closeDesktopServices(), /storage/).then(() => events.push("quit reported"));
  try {
    await setImmediate();
    assert.deepEqual(events, ["editor detached", "screen time", "site locks", "runtime stopping"]);
  } finally { finish(); }
  await result;
  assert.deepEqual(events.slice(-2), ["runtime exited", "quit reported"]);
});

test("desktop quit waits for an exclusive compaction worker even if the primary runtime already exited", async () => {
  const events: string[] = [];
  let release!: () => void;
  const maintenance = new Promise<boolean>(resolve => { release = () => resolve(true); });
  const life = Object.assign(Object.create(AppLifecycle.prototype), {
    runtime: { async stop() { return { exited: true }; } },
    storageCompactionInFlight: maintenance, devInstanceLockRepoRoot: null,
    logs: { forService: () => ({ write: (line: string) => events.push(line) }) },
  });
  const shutdown = life.shutdownRuntime();
  try {
    await setImmediate();
    assert.equal(events.includes("[desktop] Runtime stopped"), false);
  } finally { release(); }
  await shutdown;
  assert.ok(events.includes("[desktop] Runtime stopped"));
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

test("Runtime backoff resets once after uninterrupted readiness despite optional service churn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const messages: string[] = [];
  const lifecycle = Object.assign(Object.create(AppLifecycle.prototype), {
    dashboardShown: true, runtime: { state: "ready" }, quitting: false,
    lastRuntimeStatusSignature: null, runtimeRootStabilityTimer: null, runtimeRootRetryAttempt: 3,
    logs: { forService: () => ({ write(line: string) { messages.push(line); } }) },
    setStartupState() {},
  }) as {
    applyRuntimeSnapshot(s: unknown): Promise<void>;
    refreshRuntimeStatus(): Promise<void>;
    runtimeRootRetryAttempt: number;
    runtimeRootStabilityTimer: NodeJS.Timeout | null;
  };
  const apply = (acceptingWork: boolean, restarts = 0) => lifecycle.applyRuntimeSnapshot({
    acceptingWork,
    services: [{ id: "local", required: false, state: "ready", restarts }],
  });
  await apply(true);
  t.mock.timers.tick(50_000);
  await apply(false);
  assert.equal(lifecycle.runtimeRootStabilityTimer, null);
  await apply(true);
  t.mock.timers.tick(50_000);
  await lifecycle.refreshRuntimeStatus(); // No status method, simulating a failed poll.
  assert.equal(lifecycle.runtimeRootStabilityTimer, null);
  assert.equal(lifecycle.runtimeRootRetryAttempt, 3);
  await apply(true);
  t.mock.timers.tick(50_000);
  await apply(true, 1);
  t.mock.timers.tick(10_000);
  assert.equal(lifecycle.runtimeRootRetryAttempt, 0);
  await apply(true, 2);
  assert.equal(lifecycle.runtimeRootStabilityTimer, null);
  assert.equal(messages.filter(line => line.includes("retry backoff reset")).length, 1);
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
