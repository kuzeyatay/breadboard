import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDesktopApi,
  startupApi,
  PRELOAD_IPC_CHANNELS,
  type IpcRendererLike,
  type StartupStateView,
} from "../src/preload/preload";
import { IPC_CHANNELS } from "../src/shared/ipc-contract";
import { DEFAULT_GESTURE_SETTINGS } from "../src/shared/gesture-control";

class FakeIpcRenderer implements IpcRendererLike {
  readonly calls: Array<{ channel: string; args: unknown[] }> = [];
  readonly listeners = new Map<string, (event: unknown, payload: unknown) => void>();

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.calls.push({ channel, args });
    if (channel === IPC_CHANNELS.getVersions) return { app: "0.1.0", electron: "33.3.1" };
    if (channel === IPC_CHANNELS.getStartupState) {
      return { phase: "preparing", message: "Preparing", services: [] };
    }
    if (channel === IPC_CHANNELS.retryService) return true;
    if (channel === IPC_CHANNELS.openCrashReports) return true;
    if (channel === IPC_CHANNELS.restartApp) return true;
    if (channel === IPC_CHANNELS.openMicrophoneSettings) return true;
    if (channel === IPC_CHANNELS.allowThemeLocation) return true;
    if (channel === IPC_CHANNELS.setTheme) return true;
    if (channel === IPC_CHANNELS.getStartupSound) return false;
    if (channel === IPC_CHANNELS.setStartupSound) return true;
    if (channel === IPC_CHANNELS.getCurrentLocationPreference) return true;
    if (channel === IPC_CHANNELS.setCurrentLocationPreference) return true;
    if (channel === IPC_CHANNELS.getBrowserBookmarks) {
      return [{ url: "https://example.com/", title: "Example", iconUrl: "https://example.com/favicon.ico" }];
    }
    if (channel === IPC_CHANNELS.setBrowserBookmarks) return true;
    if (channel === IPC_CHANNELS.getBrowserShortcuts) return [];
    if (channel === IPC_CHANNELS.setBrowserShortcuts) return true;
    return undefined;
  }

  on(channel: string, listener: (event: unknown, payload: unknown) => void): void {
    this.listeners.set(channel, listener);
  }
}

test("the welcome screen exposes only startup controls and receives startup state", async () => {
  const ipc = new FakeIpcRenderer();
  const dashboard = createDesktopApi(ipc);
  const api = startupApi(dashboard);
  assert.deepEqual(Object.keys(api).sort(), [
    "awaitDashboardReady", "claimStartupSound", "continueToDashboard", "copyDiagnostics",
    "getStartupSound", "getStartupState", "getVersions", "onStartupState",
    "openLogsFolder", "quit", "retryService",
  ]);
  assert.equal(typeof dashboard.browserHistoryCommand, "function");
  assert.equal(typeof dashboard.getBrowserTerminalAccess, "function");
  assert.equal((await api.getStartupState()).phase, "preparing");
  const phases: string[] = [];
  const unsubscribe = api.onStartupState((state) => phases.push(state.phase));
  ipc.listeners.get(IPC_CHANNELS.startupState)?.(null, { phase: "ready" });
  unsubscribe();
  ipc.listeners.get(IPC_CHANNELS.startupState)?.(null, { phase: "failed" });
  assert.deepEqual(phases, ["ready"]);
  await api.claimStartupSound();
  await api.continueToDashboard();
  assert.deepEqual(ipc.calls.map(({ channel }) => channel), [
    IPC_CHANNELS.getStartupState, IPC_CHANNELS.claimStartupSound, IPC_CHANNELS.startupContinue,
  ]);
});

test("preload API invokes only the declared IPC contract", async () => {
  assert.deepEqual(PRELOAD_IPC_CHANNELS, IPC_CHANNELS);
  const ipc = new FakeIpcRenderer();
  const api = createDesktopApi(ipc);

  assert.deepEqual(await api.getVersions(), { app: "0.1.0", electron: "33.3.1" });
  assert.equal((await api.getStartupState()).phase, "preparing");
  assert.equal(await api.retryService("dashboard"), true);
  await api.openLogsFolder();
  assert.equal(await api.openCrashReports(), true);
  await api.copyDiagnostics();
  await api.quit();
  assert.equal(await api.restartBreadboard(), true);
  await api.pickFolder();
  assert.equal(await api.openMicrophoneSettings(), true);
  assert.equal(await api.allowThemeLocation(), true);
  assert.equal(await api.setTheme("dark"), true);
  assert.equal(await api.getStartupSound(), false);
  assert.equal(await api.setStartupSound(false), true);
  assert.equal(await api.getCurrentLocationPreference(), true);
  assert.equal(await api.setCurrentLocationPreference(true), true);
  await api.continueToDashboard();

  assert.deepEqual(
    ipc.calls.map((call) => call.channel),
    [
      IPC_CHANNELS.getVersions,
      IPC_CHANNELS.getStartupState,
      IPC_CHANNELS.retryService,
      IPC_CHANNELS.openLogs,
      IPC_CHANNELS.openCrashReports,
      IPC_CHANNELS.copyDiagnostics,
      IPC_CHANNELS.quit,
      IPC_CHANNELS.restartApp,
      IPC_CHANNELS.pickFolder,
      IPC_CHANNELS.openMicrophoneSettings,
      IPC_CHANNELS.allowThemeLocation,
      IPC_CHANNELS.setTheme,
      IPC_CHANNELS.getStartupSound,
      IPC_CHANNELS.setStartupSound,
      IPC_CHANNELS.getCurrentLocationPreference,
      IPC_CHANNELS.setCurrentLocationPreference,
      IPC_CHANNELS.startupContinue,
    ],
  );
  assert.deepEqual(ipc.calls[2]?.args, ["dashboard"]);
  assert.deepEqual(
    ipc.calls.find((call) => call.channel === IPC_CHANNELS.setTheme)?.args,
    ["dark"],
  );
  assert.deepEqual(
    ipc.calls.find((call) => call.channel === IPC_CHANNELS.setStartupSound)?.args,
    [false],
  );
  assert.deepEqual(
    ipc.calls.find((call) => call.channel === IPC_CHANNELS.setCurrentLocationPreference)?.args,
    [true],
  );
});

test("gesture control uses the fixed native bridge channel", async () => {
  const ipc = new FakeIpcRenderer();
  const api = createDesktopApi(ipc);
  for (const action of ["state", "start", "pause", "stop"] as const) await api.gestureControl(action);
  assert.deepEqual(ipc.calls, ["state", "start", "pause", "stop"].map(action => ({
    channel: IPC_CHANNELS.gestureControl, args: [action],
  })));
  await api.gestureControl("save-settings", DEFAULT_GESTURE_SETTINGS);
  assert.deepEqual(ipc.calls.at(-1), { channel: IPC_CHANNELS.gestureControl, args: ["save-settings", DEFAULT_GESTURE_SETTINGS] });
});

test("the renderer reads the durable theme and override before publishing its own theme", async () => {
  const ipc = new FakeIpcRenderer();
  await createDesktopApi(ipc).getThemeState();
  assert.deepEqual(ipc.calls, [{ channel: IPC_CHANNELS.getThemeState, args: [] }]);
});

test("startup subscriptions receive state and unsubscribe cleanly", () => {
  const ipc = new FakeIpcRenderer();
  const api = createDesktopApi(ipc);
  const received: StartupStateView[] = [];
  const unsubscribe = api.onStartupState((state) => received.push(state));
  const publish = ipc.listeners.get(IPC_CHANNELS.startupState);
  assert.ok(publish);

  const failed: StartupStateView = {
    phase: "failed",
    message: "Dashboard failed",
    services: [],
    failure: {
      serviceId: "dashboard",
      displayName: "Breadboard workspace",
      reason: "process exited",
      logTail: ["exit 1"],
    },
  };
  publish(undefined, failed);
  unsubscribe();
  publish(undefined, { phase: "ready", message: "Ready", services: [] });
  assert.deepEqual(received, [failed]);
});

test("the tabs bridge relays state and commands for browser navigation", async () => {
  const ipc = new FakeIpcRenderer();
  const api = createDesktopApi(ipc);
  const received: unknown[] = [];
  const unsubscribe = api.onTabsState((state) => received.push(state));
  const publish = ipc.listeners.get(IPC_CHANNELS.tabsState);
  assert.ok(publish);
  const state = {
    enabled: true,
    activeId: 1,
    tabs: [{ id: 1, title: "breadboard", url: "http://127.0.0.1:3000/dashboard", loading: false }],
  };
  publish(undefined, state);
  unsubscribe();
  publish(undefined, { ...state, activeId: null });
  assert.deepEqual(received, [state]);

  await api.getTabsState();
  await api.tabs({ type: "open", url: "http://127.0.0.1:3000/garden", background: true });
  await api.getBrowserNavigation();
  await api.setBrowserNavigation(false);
  await api.getBrowserBookmarks("person@example.com");
  await api.setBrowserBookmarks("person@example.com", [{
    url: "https://example.com/",
    title: "Example",
    iconUrl: "https://example.com/favicon.ico",
  }]);
  assert.deepEqual(
    ipc.calls.map((call) => [call.channel, ...call.args]),
    [
      [IPC_CHANNELS.getTabsState],
      [
        IPC_CHANNELS.tabsCommand,
        { type: "open", url: "http://127.0.0.1:3000/garden", background: true },
      ],
      [IPC_CHANNELS.getBrowserNavigation],
      [IPC_CHANNELS.setBrowserNavigation, false],
      [IPC_CHANNELS.getBrowserBookmarks, "person@example.com"],
      [
        IPC_CHANNELS.setBrowserBookmarks,
        "person@example.com",
        [{
          url: "https://example.com/",
          title: "Example",
          iconUrl: "https://example.com/favicon.ico",
        }],
      ],
    ],
  );
});

test("tab updates only invalidate the page's animation state when its visibility changes", () => {
  const ipc = new FakeIpcRenderer();
  createDesktopApi(ipc);
  const publish = ipc.listeners.get(IPC_CHANNELS.tabsState)!;
  const writes: unknown[] = [];
  const dataset = new Proxy({}, {
    set(target, name, value) {
      writes.push([name, value]);
      return Reflect.set(target, name, value);
    },
  });
  const doc = { documentElement: { dataset }, getElementById: () => ({}) };
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  try {
    const state = { persistentShell: true, tabs: [{ id: 1 }, { id: 2 }], activeId: 1, selfId: 2 };
    publish(undefined, state);
    publish(undefined, { ...state, tabs: [{ id: 1, loading: true }, { id: 2 }] });
    publish(undefined, { ...state, activeId: 2 });
    publish(undefined, { ...state, presentedId: 2 });
    publish(undefined, state);
    assert.deepEqual(writes, [
      ["persistentWindowShell", "true"],
      ["desktopTabActive", "false"],
      ["desktopTabActive", "true"],
      ["desktopTabActive", "false"],
    ]);
  } finally {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("start-page shortcuts use a separate durable collection through preload", async () => {
  const ipc = new FakeIpcRenderer();
  const api = createDesktopApi(ipc);
  const shortcuts = [{ url: "https://example.com/", title: "Example", iconUrl: "https://example.com/favicon.ico" }];
  assert.deepEqual(await api.getBrowserShortcuts("one@example.com"), []);
  assert.equal(await api.setBrowserShortcuts("one@example.com", shortcuts), true);
  assert.deepEqual(ipc.calls, [
    { channel: IPC_CHANNELS.getBrowserShortcuts, args: ["one@example.com"] },
    { channel: IPC_CHANNELS.setBrowserShortcuts, args: ["one@example.com", shortcuts] },
  ]);
});

test("setTheme sends the sun schedule only when the page has one", async () => {
  const ipc = new FakeIpcRenderer();
  const api = createDesktopApi(ipc);
  const schedule = { mode: "sun", sunriseMinutes: 390, sunsetMinutes: 1185 } as const;
  assert.equal(await api.setTheme("light", schedule), true);
  assert.equal(await api.setTheme("voice"), true);
  assert.deepEqual(
    ipc.calls.map((call) => call.args),
    [["light", schedule], ["voice"]],
  );
});
