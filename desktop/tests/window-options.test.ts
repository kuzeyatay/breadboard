import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  BREADBOARD_DARK_TITLE_BAR,
  BREADBOARD_TITLE_BAR,
  BREADBOARD_VOICE_TITLE_BAR,
  backgroundColorForSurface,
  backgroundColorForTheme,
  isWindowSurface,
  mainWindowOptions,
  popupBackgroundColor,
  tabRendererWebPreferences,
  titleBarForSurface,
  titleBarForTheme,
} from "../src/main/window-options";
import {
  DEFAULT_MINIMUM_STARTUP_VISIBLE_MS,
  FIRST_PAINT_MAX_WAIT_MS,
  FIRST_PAINT_PROBE_MAX_WAIT_MS,
  LOCAL_PAGE_LOAD_WATCHDOG_MS,
  LOCAL_PAGE_RECOVERY_DELAYS_MS,
  WELCOME_GATE_MAX_WAIT_MS,
  WINDOW_VISIBILITY_FALLBACK_MS,
  WindowManager,
  dashboardUrlWithTheme,
  isFullScreenShortcut,
  localPageRecoveryDelayMs,
  remainingStartupVisibleMs,
  synchronizeNativeTheme,
} from "../src/main/window-manager";
import { loadRecoveryUrlIfAlive } from "../src/main/tab-manager";

// These tests run in Node with fake windows. Give the browser stores their own
// empty location so constructing a manager never consults Electron's app path.
const fixtureConfigDir = path.join(os.tmpdir(), `bb-window-options-${randomUUID()}`);

/** A window fake with just enough surface for the recovery paths. */
function fakeWindow(url: string) {
  const webContents = new EventEmitter() as EventEmitter & {
    getURL: () => string;
    stop: () => void;
    executeJavaScript: (code: string, gesture?: boolean) => Promise<unknown>;
    isDestroyed: () => boolean;
    send: (channel: string, payload: unknown) => void;
  };
  webContents.getURL = () => url;
  const stopped: string[] = [];
  webContents.stop = () => {
    stopped.push(webContents.getURL());
  };
  webContents.executeJavaScript = async () => true;
  webContents.isDestroyed = () => false;
  webContents.send = () => {};
  const loaded: string[] = [];
  const files: string[] = [];
  const window = Object.assign(new EventEmitter(), {
    webContents,
    stopped,
    loaded,
    files,
    isDestroyed: (): boolean => false,
    destroy: () => {},
    hide: () => {},
    contentView: { children: [] },
    isVisible: () => true,
    show: () => {},
    // A navigation that answers nothing: no events, and a promise that never
    // settles. This is the shape a restarting dev server can leave behind.
    loadURL: (target: string) => {
      loaded.push(target);
      return new Promise<void>(() => {});
    },
    loadFile: async (file: string) => {
      files.push(file);
    },
  });
  Object.assign(webContents, { loadURL: window.loadURL, loadFile: window.loadFile });
  return window;
}

function registerFakePages(manager: WindowManager, ...windows: ReturnType<typeof fakeWindow>[]) {
  const tabs = manager.tabs as unknown as { windowFor(contents: unknown): unknown };
  tabs.windowFor = contents => windows.find(window => window.webContents === contents) ?? null;
}

/** Let queued promise callbacks run while the clock is mocked. */
async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
  }
}

test("main window options enforce renderer isolation", () => {
  const options = mainWindowOptions(
    "C:\\app\\preload.js",
    "C:\\app\\icon.ico",
    "win32",
  );
  assert.equal(options.show, false);
  assert.equal(options.title, "Breadboard");
  assert.equal(options.icon, "C:\\app\\icon.ico");
  assert.equal(options.backgroundColor, "#faf7ef");
  assert.equal(options.titleBarStyle, "hidden");
  assert.deepEqual(options.titleBarOverlay, BREADBOARD_TITLE_BAR);
  assert.deepEqual(options.titleBarOverlay, {
    color: "#faf7ef",
    symbolColor: "#13201b",
    height: 32,
  });
  assert.equal(options.webPreferences?.contextIsolation, true);
  assert.equal(options.webPreferences?.nodeIntegration, false);
  assert.equal(options.webPreferences?.sandbox, true);
  assert.equal(options.webPreferences?.webviewTag, false);
  assert.equal(options.webPreferences?.preload, "C:\\app\\preload.js");
  // The dashboard is rendered in a hidden window behind the welcome screen.
  // Throttled, that render never finishes and the handoff lands on a page of
  // empty frames — so Breadboard windows keep running out of sight.
  assert.equal(options.webPreferences?.backgroundThrottling, false);
});

test("non-Windows windows retain native title bars", () => {
  const options = mainWindowOptions("/app/preload.js", undefined, "darwin");
  assert.equal(options.titleBarStyle, undefined);
  assert.equal(options.titleBarOverlay, undefined);
});

test("dark window chrome meshes with the charcoal application palette", () => {
  assert.deepEqual(titleBarForTheme("light"), BREADBOARD_TITLE_BAR);
  assert.deepEqual(titleBarForTheme("dark"), BREADBOARD_DARK_TITLE_BAR);
  // The caption is the application's own surface colour — `--paper-surface` in
  // the dark theme — because the strip the page draws below it is that colour
  // too. A caption a shade off is the one rectangle on screen that reads as
  // belonging to a different program.
  assert.deepEqual(BREADBOARD_DARK_TITLE_BAR, {
    color: "#181d1a",
    symbolColor: "#d2d9d0",
    height: 32,
  });
  assert.equal(backgroundColorForTheme("light"), "#faf7ef");
  assert.equal(backgroundColorForTheme("dark"), "#0f1210");

  const darkOptions = mainWindowOptions(
    "C:\\app\\preload.js",
    undefined,
    "win32",
    "dark",
  );
  assert.equal(darkOptions.backgroundColor, "#0f1210");
  assert.deepEqual(darkOptions.titleBarOverlay, BREADBOARD_DARK_TITLE_BAR);
});

test("a window waits in the colour of the page it is opening", () => {
  // Chat paints its own palette edge to edge; a window that waited in
  // Breadboard's green would flash the wrong app before turning cream.
  assert.equal(popupBackgroundColor("http://localhost:3000/buzz", "light"), "#e6e6b6");
  assert.equal(popupBackgroundColor("http://localhost:3000/buzz", "dark"), "#4a4616");
  // A room deep-link is still Chat.
  assert.equal(
    popupBackgroundColor("http://localhost:3000/buzz/room_abc", "light"),
    "#e6e6b6",
  );
  // A path that merely starts with the same letters is not.
  assert.equal(
    popupBackgroundColor("http://localhost:3000/buzzer", "light"),
    backgroundColorForTheme("light"),
  );
  // Everything else waits in Breadboard's own paper.
  assert.equal(
    popupBackgroundColor("http://localhost:3000/pomodoro", "light"),
    backgroundColorForTheme("light"),
  );
  // An unreadable target must not throw on the way to a window.
  assert.equal(popupBackgroundColor("not a url", "dark"), backgroundColorForTheme("dark"));
});

test("the startup scene stays visible long enough to perceive its motion", () => {
  assert.equal(DEFAULT_MINIMUM_STARTUP_VISIBLE_MS, 2_200);
  assert.equal(WINDOW_VISIBILITY_FALLBACK_MS, 1_500);
  assert.equal(remainingStartupVisibleMs(1_000, 1_500), 1_700);
  assert.equal(remainingStartupVisibleMs(1_000, 3_500), 0);
  assert.equal(remainingStartupVisibleMs(2_000, 1_500), 2_200);
});

test("a dashboard launch carries the persisted theme into a fresh origin", () => {
  assert.equal(
    dashboardUrlWithTheme("http://127.0.0.1:43122/?source=startup", "dark"),
    "http://127.0.0.1:43122/?source=startup&theme=dark",
  );
  assert.equal(
    dashboardUrlWithTheme("http://127.0.0.1:43122/?theme=light", "dark"),
    "http://127.0.0.1:43122/?theme=dark",
  );
  assert.equal(dashboardUrlWithTheme("not a url", "dark"), "not a url");
});

test("sandboxed browser pages inherit Breadboard's preferred colour scheme", () => {
  const target: { themeSource: "system" | "light" | "dark" } = {
    themeSource: "system",
  };
  synchronizeNativeTheme("light", target);
  assert.equal(target.themeSource, "light");
  synchronizeNativeTheme("dark", target);
  assert.equal(target.themeSource, "dark");
});

test("a failed local page reload retries quickly and then settles into a bounded backoff", () => {
  assert.deepEqual(LOCAL_PAGE_RECOVERY_DELAYS_MS, [250, 500, 1_000, 2_000, 5_000]);
  assert.deepEqual(
    [-2, 0, 1, 2, 3, 4, 5, 99].map(localPageRecoveryDelayMs),
    [250, 250, 500, 1_000, 2_000, 5_000, 5_000, 5_000],
  );
  // Well past a cold route compile: the watchdog breaks deadlocks, and a slow
  // load that is still making progress must never be mistaken for one.
  assert.equal(LOCAL_PAGE_LOAD_WATCHDOG_MS, 90_000);
});

test("only a deliberate close of the current main window requests application exit", () => {
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set() },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });
  const first = fakeWindow("http://127.0.0.1:3000/dashboard");
  const internals = manager as unknown as {
    mainWindow: unknown;
    installMainWindowLifetime: (window: unknown) => void;
  };

  internals.mainWindow = first;
  internals.installMainWindowLifetime(first);
  first.emit("closed");
  assert.equal(
    manager.consumeMainWindowCloseRequest(),
    false,
    "an unexpected window loss must be recoverable",
  );

  const second = fakeWindow("http://127.0.0.1:3000/dashboard");
  internals.mainWindow = second;
  internals.installMainWindowLifetime(second);
  second.emit("close");
  second.emit("closed");
  assert.equal(manager.consumeMainWindowCloseRequest(), true);
  assert.equal(
    manager.consumeMainWindowCloseRequest(),
    false,
    "close intent must not leak into a later replacement window",
  );
});

test("main window teardown waits for the lifecycle owner and a declined close leaves the session live", () => {
  let allowed = false;
  let stopping = false;
  let requests = 0;
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir, allowed:{origins:new Set()},
    startupHtmlPath:"startup.html", preloadPath:"preload.js",
    confirmMainWindowClose:() => allowed,
    onMainWindowCloseRequested:() => { requests++; return stopping; },
  });
  const window = fakeWindow("about:blank");
  const internals = manager as unknown as { mainWindow: unknown; installMainWindowLifetime(w: unknown): void };
  internals.mainWindow = window;
  let committed = 0;
  window.on("close", event => { if (!event.defaultPrevented) committed++; });
  internals.installMainWindowLifetime(window);
  const close = () => window.emit("close", {defaultPrevented:false, preventDefault() { this.defaultPrevented = true; }});
  close();
  assert.deepEqual([requests,committed],[0,0]);
  assert.equal(manager.consumeMainWindowCloseRequest(),false);
  allowed = true;
  stopping = true;
  close();
  assert.deepEqual([requests,committed],[1,0]);
  stopping = false;
  close();
  assert.deepEqual([requests,committed],[2,1]);
});

test("a tab destroyed during reconnect cannot escape as an unhandled rejection", async () => {
  let destroyed = false;
  const contents = {
    isDestroyed: () => destroyed,
    loadURL: async () => {
      destroyed = true;
      throw new TypeError("Object has been destroyed");
    },
  };

  assert.equal(await loadRecoveryUrlIfAlive(contents, "http://127.0.0.1:3000/browser"), false);
  assert.equal(await loadRecoveryUrlIfAlive(contents, "http://127.0.0.1:3000/browser"), false);
});

test("a renderer disposed during a dashboard restart cannot crash the desktop", () => {
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set() },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });
  const window = fakeWindow("http://127.0.0.1:3000/dashboard");
  window.webContents.isDestroyed = () => false;
  window.webContents.send = () => {
    throw new Error("Render frame was disposed before WebFrameMain could be accessed");
  };
  (manager as unknown as { mainWindow: unknown }).mainWindow = window;

  assert.doesNotThrow(() => manager.sendToRenderer("breadboard:startup-state", { phase: "ready" }));
});

test("a renderer disposed during page lookup cannot interrupt a state notification", () => {
  const messages: string[] = [];
  const manager = Object.assign(Object.create(WindowManager.prototype), {
    mainWindow: { isDestroyed: () => false },
    page() { throw new Error("Object has been destroyed"); },
    log(message: string) { messages.push(message); },
  });
  manager.sendToRenderer("breadboard:startup-state", {});
  assert.match(messages.join("\n"), /Object has been destroyed/);
});

test("a startup window can close or navigate elsewhere while its page loads", async () => {
  let closed = false;
  const window = {
    isDestroyed: () => closed,
    isVisible() { assert.fail("queried a closed or superseded window"); },
  };
  const contents = {
    isDestroyed: () => closed,
    async loadFile() { closed = true; },
  };
  const manager = Object.assign(Object.create(WindowManager.prototype), {
    tabs: { setNotificationsVisible() {} },
    createMainWindow: () => window,
    discardDashboardPreload() {},
    page: () => contents,
    options: { startupHtmlPath: "startup.html" },
  });
  await manager.showStartupScreen();
  closed = false;
  contents.loadFile = async () => { throw Object.assign(new Error("superseded"), { errno: -3 }); };
  await manager.showStartupScreen();
  contents.loadFile = async () => { throw new Error("missing startup.html"); };
  await assert.rejects(manager.showStartupScreen(), /missing startup.html/);
});

test("showing the recovery screen cancels a previous dashboard waiting for welcome", async () => {
  const original = "http://127.0.0.1:43121/";
  const loads: string[] = [];
  let release!: () => void;
  const welcome = new Promise<void>(resolve => { release = resolve; });
  const window = fakeWindow("file:///startup.html");
  Object.assign(window.webContents, { async loadURL(url: string) { loads.push(url); } });
  const manager = Object.assign(Object.create(WindowManager.prototype), {
    tabs: { setNotificationsVisible() {}, prepareStartupWindow() {} },
    options: { minimumStartupVisibleMs: 0, startupHtmlPath: "startup.html" },
    mainWindow: window, startupShownAt: performance.now(),
    createMainWindow: () => window, page: () => window.webContents,
    discardDashboardPreload() {}, installLocalPageRecovery() {}, restoreTabSession() {},
    beginDashboardPreload: () => ({ settled: Promise.resolve("failed") }),
    waitForStartupContinue: () => welcome,
  });
  const first = manager.showDashboard(original);
  await manager.showStartupScreen();
  release();
  await first;
  assert.deepEqual(loads, [], "the retired request navigated back to an old dashboard");
  assert.ok(manager.startupShownAt);
});

test("a failed dashboard navigation reloads the last owned URL", async () => {
  const target = "http://127.0.0.1:3000/dashboard";
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set(["http://127.0.0.1:3000"]) },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });
  const window = fakeWindow("chrome-error://chromewebdata/");
  registerFakePages(manager, window);

  (
    manager as unknown as {
      installLocalPageRecovery: (window: unknown, url: string) => void;
    }
  ).installLocalPageRecovery(window, target);
  window.webContents.emit(
    "did-fail-load",
    {},
    -102,
    "Connection refused",
    target,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 320));

  assert.deepEqual(window.loaded, [target]);
  window.emit("closed");
});

test("a navigation that answers nothing is abandoned instead of ending the retry loop", async () => {
  const target = "http://127.0.0.1:3000/dashboard";
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set(["http://127.0.0.1:3000"]) },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });
  const window = fakeWindow("chrome-error://chromewebdata/");
  registerFakePages(manager, window);

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    (
      manager as unknown as {
        installLocalPageRecovery: (window: unknown, url: string) => void;
      }
    ).installLocalPageRecovery(window, target);
    window.webContents.emit("did-fail-load", {}, -102, "Connection refused", target, true);

    mock.timers.tick(LOCAL_PAGE_RECOVERY_DELAYS_MS[0]);
    await flush();
    assert.deepEqual(window.loaded, [target], "the first retry should have been attempted");

    // The load reports neither success nor failure — the state the stranded
    // reconnect scene was found in. Everything short of the watchdog is silent.
    mock.timers.tick(LOCAL_PAGE_LOAD_WATCHDOG_MS - 1);
    await flush();
    assert.deepEqual(window.loaded, [target], "a load in progress must not be interrupted");

    mock.timers.tick(1);
    await flush();
    assert.equal(window.stopped.length, 1, "the hung navigation should be abandoned");

    mock.timers.tick(LOCAL_PAGE_RECOVERY_DELAYS_MS[1]);
    await flush();
    assert.deepEqual(window.loaded, [target, target], "the loop should still be asking");
  } finally {
    mock.timers.reset();
    window.emit("closed");
  }
});

test("a reconnecting window keeps asking after a load finishes on an error page", async () => {
  const target = "http://127.0.0.1:3000/dashboard";
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set(["http://127.0.0.1:3000"]) },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    recoveryHtmlPath: "C:\\app\\startup\\recovery.html",
    preloadPath: "C:\\app\\preload.js",
  });
  const failed = fakeWindow(target);
  const replacement = fakeWindow("chrome-error://chromewebdata/");
  registerFakePages(manager, failed, replacement);
  const internals = manager as unknown as {
    mainWindow: unknown;
    buildWindow: () => unknown;
    parkOffscreen: (window: unknown) => void;
    installLocalPageRecovery: (window: unknown, url: string) => void;
  };
  internals.mainWindow = failed;
  internals.buildWindow = () => replacement;
  internals.parkOffscreen = () => {};

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    internals.installLocalPageRecovery(failed, target);
    failed.webContents.emit("did-fail-load", {}, -102, "Connection refused", target, true);
    await flush();
    assert.deepEqual(
      failed.files,
      ["C:\\app\\startup\\recovery.html"],
      "the visible window should show the reconnect scene",
    );

    mock.timers.tick(LOCAL_PAGE_RECOVERY_DELAYS_MS[0]);
    await flush();
    assert.deepEqual(replacement.loaded, [target]);

    // Chromium finishes loading its own error document for a refused
    // connection. Treating that as an outcome is what used to end the loop.
    replacement.webContents.emit("did-finish-load");
    await flush();
    mock.timers.tick(LOCAL_PAGE_RECOVERY_DELAYS_MS[1]);
    await flush();
    assert.deepEqual(
      replacement.loaded,
      [target, target],
      "an error document must not be mistaken for a recovered dashboard",
    );
  } finally {
    mock.timers.reset();
    failed.emit("closed");
    replacement.emit("closed");
  }
});

test("closing the offscreen reconnect window retries only while its original page owns recovery", async t => {
  const target = "http://127.0.0.1:3000/dashboard";
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set([new URL(target).origin]) },
    startupHtmlPath: "startup.html", preloadPath: "preload.js",
  });
  const failed = fakeWindow(target);
  const replacements: ReturnType<typeof fakeWindow>[] = [];
  const internals = Object.assign(manager as unknown as {
    installLocalPageRecovery(window: unknown, url: string): void;
  }, {
    mainWindow: failed,
    parkOffscreen() {},
    buildWindow() {
      const window = fakeWindow("about:blank");
      replacements.push(window);
      registerFakePages(manager, failed, ...replacements);
      return window;
    },
  });
  registerFakePages(manager, failed);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => failed.emit("closed"));
  internals.installLocalPageRecovery(failed, target);
  failed.webContents.emit("did-fail-load", {}, -102, "Connection refused", target, true);
  assert.equal(replacements.length, 1);
  const first = replacements[0]!;
  first.isDestroyed = () => true;
  first.emit("closed");
  assert.equal(replacements.length, 1, "do not create a window inside native teardown");
  t.mock.timers.tick(LOCAL_PAGE_RECOVERY_DELAYS_MS.at(-1)!);
  assert.equal(replacements.length, 2, "the visible reconnect screen lost its replacement");
  const second = replacements[1]!;
  second.isDestroyed = () => true;
  second.emit("closed");
  failed.emit("closed");
  t.mock.timers.tick(LOCAL_PAGE_RECOVERY_DELAYS_MS.at(-1)!);
  assert.equal(replacements.length, 2, "closing the real window must end recovery");
});

test("reconnect retries a native window setup failure and preserves tab listeners after handoff", async t => {
  const target = "http://127.0.0.1:3000/dashboard";
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set([new URL(target).origin]) },
    startupHtmlPath: "startup.html", preloadPath: "preload.js",
  });
  const failed = Object.assign(fakeWindow(target), {
    isFullScreen: () => false, isMaximized: () => false, getBounds: () => ({}),
  });
  let destroyed = 0;
  const unusable = Object.assign(fakeWindow(target), { destroy() { destroyed++; } });
  const recovered = Object.assign(fakeWindow(target), { setBounds() {} });
  const tabListener = () => {};
  recovered.webContents.on("did-finish-load", tabListener);
  recovered.webContents.on("did-fail-load", tabListener);
  registerFakePages(manager, failed, unusable, recovered);
  let builds = 0;
  const internals = Object.assign(manager as unknown as {
    installLocalPageRecovery(window: unknown, url: string): void;
  }, {
    mainWindow: failed,
    buildWindow() { return ++builds === 1 ? unusable : recovered; },
    parkOffscreen(window: unknown) { if (window === unusable) throw new Error("unavailable native window"); },
    prepareWindowReveal() {}, unparkWindow() {}, async waitForFirstPaint() {},
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => { failed.emit("closed"); recovered.emit("closed"); });
  internals.installLocalPageRecovery(failed, target);
  failed.webContents.emit("did-fail-load", {}, -102, "Connection refused", target, true);
  if (process.platform === "win32") {
    assert.equal(destroyed, 0, "native siblings must be detached before the parent is retired");
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal(destroyed, 1);
  assert.equal(builds, 1);
  t.mock.timers.tick(LOCAL_PAGE_RECOVERY_DELAYS_MS.at(-1)!);
  assert.equal(builds, 2);
  recovered.webContents.emit("did-finish-load");
  await flush();
  assert.equal(internals.mainWindow, recovered);
  assert.ok(recovered.webContents.listeners("did-finish-load").includes(tabListener));
  assert.ok(recovered.webContents.listeners("did-fail-load").includes(tabListener));
});

test("the first-paint probe cannot outlast a wedged renderer", async () => {
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set() },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });
  // The probe caps itself inside the page, so the ceiling around it only has to
  // outlast that; a renderer too busy to run its own timer is what it is for.
  assert.equal(FIRST_PAINT_MAX_WAIT_MS, FIRST_PAINT_PROBE_MAX_WAIT_MS + 3_000);

  const window = fakeWindow("http://127.0.0.1:3000/dashboard");
  window.webContents.executeJavaScript = () => new Promise<unknown>(() => {});
  const waited = Date.now();
  await (
    manager as unknown as {
      waitForFirstPaint: (window: unknown, maxWaitMs?: number) => Promise<void>;
    }
  ).waitForFirstPaint(window, 40);
  assert.ok(Date.now() - waited < 1_000, "the wait should have been capped");
});

test("the dashboard waits behind the welcome screen", async () => {
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set() },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });

  // Nobody has clicked yet, so the gate stays shut.
  let opened = false;
  const pending = manager.waitForStartupContinue().then(() => {
    opened = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened, false);

  manager.markStartupContinued();
  await pending;
  assert.equal(opened, true);

  // A dismissal that lands before anyone waits is remembered, so the order the
  // renderer and the service supervisor finish in cannot deadlock startup.
  await manager.waitForStartupContinue();

  // ...and the failsafe is generous enough that it never races a real person.
  assert.equal(WELCOME_GATE_MAX_WAIT_MS, 300_000);
});

test("the startup screen keeps loading until the dashboard behind it has painted", async () => {
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set() },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });

  // Nothing is preloading yet, so the welcome must not be held back for a
  // window that was never started — that would stall the one case already fine.
  const idle = Date.now();
  await manager.waitForDashboardPaint();
  assert.ok(Date.now() - idle < 400, "an absent preload should not be waited on");

  // Reaching the preload through the private field keeps this a unit test of
  // the wait rather than of Electron's window lifecycle.
  let settle: (outcome: "loaded" | "failed") => void = () => {};
  (manager as unknown as { dashboardPreload: unknown }).dashboardPreload = {
    window: { isDestroyed: () => false },
    url: "http://127.0.0.1:3000/",
    settled: new Promise<"loaded" | "failed">((resolve) => {
      settle = resolve;
    }),
  };

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let ready = false;
    const pending = manager.waitForDashboardPaint().then(() => { ready = true; });
    mock.timers.tick(5 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ready, false, "elapsed time must not reveal unfinished startup tabs");
    settle("loaded");
    await pending;
    assert.equal(ready, true);
  } finally {
    mock.timers.reset();
  }
});

test("a fresh startup screen asks for the welcome to be dismissed again", async () => {
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set() },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
    welcomeGateMaxWaitMs: 20,
  });
  manager.markStartupContinued();
  await manager.waitForStartupContinue();

  // showStartupScreen() needs a real window; reaching the same reset through the
  // private field keeps this a unit test of the gate rather than of Electron.
  (manager as unknown as { startupContinued: boolean }).startupContinued = false;
  const started = Date.now();
  await manager.waitForStartupContinue();
  assert.ok(Date.now() - started >= 15, "the gate should have waited for the failsafe");
});

test("repeated tab theme reports do not repeat native scheme changes", () => {
  let scheme: "system" | "light" | "dark" = "system";
  const changes: string[] = [];
  const target = {
    get themeSource() { return scheme; },
    set themeSource(value: "system" | "light" | "dark") {
      scheme = value;
      changes.push(value);
    },
  };
  for (const theme of ["light", "light", "dark", "dark", "light"] as const) {
    synchronizeNativeTheme(theme, target);
  }
  assert.deepEqual(changes, ["light", "dark", "light"]);
});

test("inactive tab renderers use Chromium background throttling", () => {
  const options = tabRendererWebPreferences("C:\\app\\preload.js");
  assert.equal(options.backgroundThrottling, true);
  assert.equal(options.contextIsolation, true);
  assert.equal(options.sandbox, true);
  assert.equal(options.preload, "C:\\app\\preload.js");
});

function startupSoundFixture(outcome: Promise<"loaded" | "failed"> = Promise.resolve("loaded")) {
  const startupHtmlPath = "C:\\app\\startup\\index.html";
  const manager = new WindowManager({
    allowed: { origins: new Set() }, startupHtmlPath, preloadPath: "C:\\app\\preload.js",
    browserExtensionsConfigDir: __dirname,
  });
  const window = fakeWindow(pathToFileURL(startupHtmlPath).toString() + "?theme=dark");
  Object.assign(window.webContents, { id: 7 });
  const preload = {
    window: fakeWindow("http://127.0.0.1:3000/"),
    settled: outcome,
  };
  const state = manager as unknown as {
    mainWindow: typeof window;
    startupShownAt: number | null;
    startupContinued: boolean;
    dashboardPreload: typeof preload | null;
  };
  Object.assign(state, { mainWindow: window, startupShownAt: performance.now(), dashboardPreload: preload });
  return { manager, window, preload, state };
}

test("only the current startup can claim the chime, once across renderer reloads", async () => {
  const { manager, window, state } = startupSoundFixture();
  assert.equal(await manager.claimStartupSound(99), false, "another renderer cannot claim it");
  assert.deepEqual(await Promise.all([
    manager.claimStartupSound(7), manager.claimStartupSound(7),
  ]), [true, false]);
  // showStartupScreen resets the welcome and replaces its document; it must not
  // reset the launch's sound allowance along with renderer-local variables.
  const reloaded = fakeWindow(window.webContents.getURL());
  Object.assign(reloaded.webContents, { id: 8 });
  state.mainWindow = reloaded;
  state.startupContinued = false;
  assert.equal(await manager.claimStartupSound(8), false);
});

test("reconnect navigation during dashboard paint cannot receive the startup chime", async () => {
  let finish!: (outcome: "loaded" | "failed") => void;
  const { manager, window } = startupSoundFixture(new Promise(resolve => { finish = resolve; }));
  const pending = manager.claimStartupSound(7);
  window.webContents.getURL = () => "file:///C:/app/startup/recovery.html?theme=dark";
  finish("loaded");
  assert.equal(await pending, false);
  assert.equal(await manager.claimStartupSound(7), false);
});

test("failed, absent, discarded, or destroyed dashboard preloads cannot announce startup", async () => {
  const failed = startupSoundFixture(Promise.resolve("failed"));
  assert.equal(await failed.manager.claimStartupSound(7), false);
  const absent = startupSoundFixture();
  absent.state.dashboardPreload = null;
  assert.equal(await absent.manager.claimStartupSound(7), false);
  for (const retire of ["discard", "destroy"] as const) {
    let finish!: (outcome: "loaded" | "failed") => void;
    const fixture = startupSoundFixture(new Promise(resolve => { finish = resolve; }));
    const pending = fixture.manager.claimStartupSound(7);
    if (retire === "discard") fixture.state.dashboardPreload = null;
    else fixture.preload.window.isDestroyed = () => true;
    finish("loaded");
    assert.equal(await pending, false, retire);
  }
});

test("continuing a silent launch retires the chime before any later recovery", async () => {
  const { manager, state } = startupSoundFixture();
  manager.markStartupContinued();
  state.startupContinued = false;
  assert.equal(await manager.claimStartupSound(7), false);
});

test("fullscreen shortcuts handle F11 directly with a keyboard fallback", () => {
  const input = {
    type: "keyDown",
    key: "F11",
    control: false,
    meta: false,
    shift: false,
    isAutoRepeat: false,
  };
  assert.equal(isFullScreenShortcut(input), true);
  assert.equal(isFullScreenShortcut({ ...input, type: "keyUp" }), false);
  assert.equal(isFullScreenShortcut({ ...input, isAutoRepeat: true }), false);
  assert.equal(
    isFullScreenShortcut({ ...input, key: "f", control: true, shift: true }),
    true,
  );
  assert.equal(isFullScreenShortcut({ ...input, key: "f", control: true }), false);
});

test("a full-screen surface takes the window chrome with it", () => {
  // Voice mode paints the whole window terracotta; a cream caption strip across
  // the top of it reads as a bug rather than as the app frame. The native
  // cluster is matched to the wash at that corner, not the darker base colour
  // beneath the rest of the stage, so it does not leave a flat rectangle.
  assert.deepEqual(titleBarForSurface("voice"), BREADBOARD_VOICE_TITLE_BAR);
  assert.deepEqual(BREADBOARD_VOICE_TITLE_BAR, {
    color: "#c85b42",
    symbolColor: "#fdeade",
    height: 32,
  });
  // The hidden window sheet still uses the stage's actual base colour.
  assert.equal(backgroundColorForSurface("voice"), "#c1543c");

  // The themes still resolve the way they did.
  assert.deepEqual(titleBarForSurface("light"), BREADBOARD_TITLE_BAR);
  assert.deepEqual(titleBarForSurface("dark"), BREADBOARD_DARK_TITLE_BAR);
  assert.deepEqual(titleBarForTheme("dark"), titleBarForSurface("dark"));
  assert.equal(backgroundColorForTheme("light"), backgroundColorForSurface("light"));

  // Anything else is refused, so the renderer cannot paint arbitrary chrome.
  assert.equal(isWindowSurface("voice"), true);
  assert.equal(isWindowSurface("light"), true);
  assert.equal(isWindowSurface("sepia"), false);
  assert.equal(isWindowSurface(undefined), false);
});

test("a popped-out window waits in the loading scene rather than in a flat sheet", async () => {
  // Opening a local page can take seconds the first time it is asked for, and
  // there is no document in that gap for a route's own loading state to live
  // in — which is how a click used to land on a window painted one flat colour.
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: { origins: new Set(["http://127.0.0.1:3000"]) },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });
  const window = fakeWindow("about:blank");
  let sheet: string | undefined;
  (
    manager as unknown as { buildWindow: (backgroundColor?: string) => unknown }
  ).buildWindow = (backgroundColor?: string) => {
    sheet = backgroundColor;
    return window;
  };

  const target = "http://127.0.0.1:3000/buzz";
  manager.openPopupWindow(target);
  await flush();

  assert.deepEqual(
    window.files,
    ["C:\\app\\startup\\loading.html"],
    "the window should be given the loading scene to paint first",
  );
  assert.deepEqual(window.loaded, [target], "and then be sent to its real page");
  // The sheet Chromium paints between the two documents is the only thing the
  // scene cannot cover, so it stays the destination's own colour.
  assert.equal(sheet, "#e6e6b6");

  window.emit("closed");
});

test("the loading scene is never somewhere a window can be recovered to", async () => {
  const manager = new WindowManager({
    browserExtensionsConfigDir: fixtureConfigDir,
    allowed: {
      origins: new Set(["http://127.0.0.1:3000"]),
      localFiles: new Set(["file:///C:/app/startup/loading.html"]),
    },
    startupHtmlPath: "C:\\app\\startup\\index.html",
    preloadPath: "C:\\app\\preload.js",
  });
  const recoverable = (
    manager as unknown as { isRecoverableLocalPage: (url: string) => boolean }
  ).isRecoverableLocalPage.bind(manager);
  // Remembering it would send a window that lost its page back to the picture
  // of a window waiting for one.
  assert.equal(recoverable("file:///C:/app/startup/loading.html"), false);
  assert.equal(recoverable("http://127.0.0.1:3000/buzz"), true);
});
