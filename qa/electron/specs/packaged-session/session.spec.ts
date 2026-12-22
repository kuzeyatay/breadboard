import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, realpathSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "@playwright/test";
import type { ElectronApplication, Page } from "playwright";
import type { TabsState } from "../../../../desktop/src/shared/ipc-contract";
import { createQaEnvironment, qaDashboardEnvironment } from "../../environment";
import { residencyBuildFiles } from "../../residency-root";
import { ElectronQaHarness } from "../../fixtures";
import { resolveElectronQaHarnessLaunchOptions } from "../../harness-launch-options";
import { registerAndSignIn, signIn } from "../../user-journeys";
import { sessionSampler, type SessionSample } from "../../session-sampler";
import { captureSessionViews } from "../../session-views";
import { inspectMainCpu, inspectRendererCpu, inspectSessionSurfaces } from "../../session-diagnostics";
import { seedSessionProfile, sessionSearches } from "../../session-profile";
import {
  attachPdf, checkComposerKey, clickLocalSite, focusComposer, initialTab, inspectFailedReturn, localSites, present,
  processRoles, releaseFixtureFocus, shellForGuests, usable,
  type ComposerTiming, type Destination, type Visit,
} from "../../residency";

const exe = process.env.BREADBOARD_QA_PACKAGED_EXE?.trim();
const repo = resolve(__dirname, "../../../..");
const repoExe = join(repo, "desktop/.dev-electron/current/Breadboard.exe");

// Fingerprint the actual shell, controller and dashboard before accounting starts.
async function buildId(executable: string, development: boolean) {
  const resources = join(dirname(executable), "resources");
  const dashboard = join(resources, "app-services", "dashboard-standalone", "dashboard");
  const hash = createHash("sha256");
  const files = development ? [executable, ...[...residencyBuildFiles(undefined, false),
    "desktop/package.json", "desktop/dist/main/main.js", "desktop/dist/main/app-lifecycle.js",
    "desktop/dist/main/memory-saver.js", "desktop/build-resources/bin/runtime-supervisor.exe",
    "dashboard/.next-desktop/standalone/server.js", "dashboard/scripts/runtime-v2-background-executor.mjs",
  ].map(path => join(repo, path))] : [executable, join(resources, "app.asar"), join(resources, "bin", "breadboard-runtime.exe"),
    join(dashboard, ".next-desktop", "BUILD_ID"), join(dashboard, "server.js"),
    join(dashboard, "worker-src", "lib", "conversations", "schema.ts"),
    join(resources, "app-services", "dashboard", "scripts", "runtime-v2-background-executor.mjs")];
  for (const path of files) {
    const file = createHash("sha256");
    for await (const chunk of createReadStream(path)) file.update(chunk);
    hash.update(file.digest());
  }
  return hash.digest("hex");
}

const darkGlass = process.env.BREADBOARD_QA_SESSION_GLASS === "1";

async function setTerminalGlass(qa: ElectronQaHarness) {
  // Seed the normal appearance settings before the measured launch. Only
  // the fresh account just registered by this test can receive the change.
  const snapshot = await qa.app.securitySnapshot();
  assert.equal(realpathSync.native(snapshot.userData), realpathSync.native(qa.run.paths.userDataDir));
  await qa.page.evaluate(async () => {
    if (!["127.0.0.1", "localhost"].includes(location.hostname)) throw Error("Expected local QA Dashboard");
    // Local first-account setup assigns its own email. Keep it inside the
    // QA page and use the same signed-in owner as the appearance picker.
    const session = await fetch("/api/auth/session");
    const account = session.ok && (await session.json()).user;
    const ownerKey = account?.email?.trim().toLowerCase() || String(account?.id ?? "");
    if (!ownerKey) throw Error("Missing QA account");
    const page = "new-tab", theme = "dark", background = "random-colors";
    const response = await fetch("/api/profile/page-appearance?" + new URLSearchParams({ ownerKey, page }), {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ page, theme, value: { background, nextChangeAt: null } }),
    });
    if (!response.ok || (await response.json()).value?.background !== background) throw Error("Cannot seed QA wallpaper " + response.status);
    localStorage.setItem("breadboard:theme", theme);
    localStorage.setItem("breadboard:theme-mode", "manual");
    localStorage.setItem("breadboard:page-appearance:" + encodeURIComponent(ownerKey) + ":" + page,
      JSON.stringify({ backgrounds: { light: "none", dark: background } }));
    // The measured launch can use a different loopback port. Its first
    // page restores the desktop preference before checking localStorage.
    // Persist the choice through the same bridge as the appearance picker.
    const bridge = (window as Window & { breadboardDesktop?: {
      setTheme(theme: "dark", schedule: { mode: "manual" }): Promise<boolean>;
      getThemeState(): Promise<{ theme: string; schedule: { mode: string } } | null>;
    } }).breadboardDesktop;
    window.dispatchEvent(new CustomEvent("breadboard:theme-mode-change", { detail: "manual" }));
    if (!bridge || !await bridge.setTheme(theme, { mode: "manual" })) throw Error("Cannot set QA desktop theme");
    const state = await bridge.getThemeState();
    if (state?.theme !== theme || state.schedule.mode !== "manual") throw Error("QA desktop theme did not persist");
  });
}

async function verifyTerminalGlass(app: ElectronApplication, tab: Visit) {
  return app.evaluate(async ({ webContents }, { id, url }) => {
    const guest = webContents.fromId(id);
    if (!guest || guest.getURL() !== url || new URL(url).pathname !== "/terminal") throw Error("Wrong Terminal");
    return guest.executeJavaScript(`new Promise((resolve, reject) => {
      const stop = performance.now() + 15000;
      function check() {
        const surface = document.querySelector('[data-dashboard-page][data-combined-home="true"]');
        const colors = surface?.querySelector('[data-color-source="random"][data-active="true"][data-theme="dark"]');
        const wall = surface?.querySelector('canvas[data-ambient-canvas][data-drawing]');
        const lenses = surface?.querySelectorAll('[data-glass-ready] > canvas').length ?? 0;
        if (!document.hidden && document.documentElement.dataset.theme === "dark" &&
            colors && wall?.width && wall.height && lenses >= 4) {
          return resolve({ width: wall.width, height: wall.height, lenses });
        }
        if (performance.now() > stop) return reject(Error("Missing dark Terminal glass, theme=" +
          document.documentElement.dataset.theme + " random=" + !!colors + " drawing=" + !!wall + " lenses=" + lenses));
        setTimeout(check, 50);
      }
      check();
    })`);
  }, { id: tab.document.contents, url: tab.url });
}

async function setup(qa: ElectronQaHarness, n: number, pdf: Buffer) {
  await qa.start();
  await registerAndSignIn(await qa.dismissWelcome(), qa.run.bootstrap.auth, undefined, origin => qa.authenticatedHome(origin));
  const page = qa.page;
  const slugs = await page.evaluate(async count => {
    const slugs: string[] = [];
    for (let i = 0; i < count; i++) {
      const result = await fetch("/api/clusters", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Session reading room " + (i + 1), description: "" }),
      });
      if (result.status !== 201) throw Error("Session Garden creation failed " + result.status);
      slugs.push((await result.json()).slug);
    }
    return slugs;
  }, n === 8 ? 2 : 9);
  const routes: Destination[] = slugs.map(slug => ({ role: "garden", url: "/gardens/" + encodeURIComponent(slug) }));
  for (let i = 0; i < (n === 8 ? 1 : 4); i++) {
    const url = new URL(await attachPdf(page, i, pdf));
    routes.push({ role: "pdf", url: url.pathname + url.search });
  }
  for (let i = 1; i <= (n === 8 ? 1 : 2); i++) routes.push({ role: "terminal", url: "/terminal?fixture=" + i });
  routes.push({ role: "plan", url: "/plan" }, { role: "settings", url: "/settings" });
  while (routes.length < n) routes.push({ role: "site", url: "/site/" + routes.length });
  if (darkGlass) await setTerminalGlass(qa);
  qa.diagnostics.assertNoFatal("session profile");
  assert.equal((await qa.shutdown()).exitCode, 0);
  const profile = seedSessionProfile(qa.run.paths, slugs);
  return { profile: darkGlass ? { ...profile, terminalAppearance: "dark-random-glass" } : profile, routes };
}

async function checkLaunch(qa: ElectronQaHarness, exe: string, development: boolean) {
  const actual = await qa.app.securitySnapshot();
  assert((development || actual.isPackaged) && actual.windows.length > 0);
  assert(actual.windows.every(window => !window.nodeIntegration && !window.webviewTag && window.contextIsolation && window.sandbox));
  assert.equal(realpathSync.native(actual.userData), realpathSync.native(qa.run.paths.userDataDir));
  const result = await qa.app.application.evaluate(async ({ app, screen, nativeTheme, powerMonitor }) => {
    const display = screen.getPrimaryDisplay();
    const hardware = await app.getGPUInfo("basic") as { gpuDevice?: Array<{ vendorId: number; deviceId: number; active?: boolean }> };
    return {
      path: process.execPath,
      appRoot: app.getAppPath(),
      isolated: process.argv.includes("--breadboard-dev") && process.argv.includes("--breadboard-qa") &&
        process.env.BREADBOARD_QA_MODE === "1" && process.env.BREADBOARD_DESKTOP_DASHBOARD_MODE === "standalone",
      switches: {
        dev: process.argv.includes("--breadboard-dev") || process.argv.includes("--breadboard-qa"),
        managed: process.argv.includes("--breadboard-memory-saver"),
        gpuOff: app.commandLine.hasSwitch("disable-gpu"),
        lowEnd: app.commandLine.hasSwitch("enable-low-end-device-mode"),
        fullColor: app.commandLine.hasSwitch("disable-rgba-4444-textures"),
        limit: app.commandLine.getSwitchValue("renderer-process-limit"),
        flags: app.commandLine.getSwitchValue("js-flags"),
      },
      display: { size: display.size, scale: display.scaleFactor, refresh: display.displayFrequency,
        dark: nativeTheme.shouldUseDarkColors, gpu: app.getGPUFeatureStatus().gpu_compositing,
        adapters: hardware.gpuDevice?.map(({ vendorId, deviceId, active }) => ({ vendorId, deviceId, active })),
        battery: powerMonitor.isOnBatteryPower() },
    };
  });
  assert.equal(realpathSync.native(result.path), realpathSync.native(exe));
  if (development) {
    assert(result.isolated);
    assert.equal(realpathSync.native(result.appRoot), realpathSync.native(join(repo, "desktop")));
  }
  assert.deepEqual(result.switches, { dev: development, managed: true, lowEnd: true, fullColor: true, gpuOff: false,
    limit: "6", flags: "--optimize-for-size --max-old-space-size=768" });
  assert.equal(result.display.gpu, "enabled", "Hardware compositing must be enabled");
  return { processors: cpus().length, cpu: cpus()[0]?.model, switches: result.switches, display: result.display };
}

// The first Garden owns the test's Playwright Page, but it does not own
// the website. Use the same target-checked command as the visible toolbar.
async function useSiteToolbar(app: ElectronApplication, tab: Visit, origin: string, next?: string) {
  const local = new URL(tab.url);
  assert(tab.role === "site" && local.hostname === "127.0.0.1" && local.protocol === "http:" &&
    local.origin === origin && (!next || next === origin + "/site/99"));
  const shell = await shellForGuests(app, [tab.document.contents]);
  const command = next ? { type: "browser-navigate", input: next } : { type: "back" };
  const accepted = await app.evaluate(async ({ webContents }, { shell, id, command }) => {
    const host = webContents.fromId(shell);
    if (!host || !new URL(host.getURL()).pathname.endsWith("/window-shell/index.html")) return false;
    return host.executeJavaScript(`(async () => {
      const bridge = window.breadboardDesktop;
      const state = await bridge.getTabsState();
      const target = state.tabs.find(tab => tab.id === ${id});
      if (!target || state.activeId !== target.id || state.presentedId !== target.id) return false;
      return bridge.tabs({ ...${JSON.stringify(command)}, targetTabId: target.id,
        generation: target.generation, presentationRevision: state.presentationRevision });
    })()`);
  }, { shell, id: tab.id, command });
  assert.equal(accepted, true, "Website toolbar rejected " + command.type);
}

async function typeInTerminal(app: ElectronApplication, terminal: Visit) {
  assert.equal(terminal.role, "terminal");
  await app.evaluate(async ({ webContents }, { identity, url }) => {
    const page = webContents.fromId(identity.contents);
    const expected = new URL(url);
    const actual = page && URL.parse(page.getURL());
    if (!page || !actual || actual.origin !== expected.origin || actual.pathname !== "/terminal" ||
        actual.searchParams.get("fixture") !== expected.searchParams.get("fixture")) throw Error("Missing Terminal");
    // A DOM focus() call can leave the host's input method on the previous
    // guest after restore. Deliver a single real click to the search field.
    const point = await page.executeJavaScript(`new Promise((resolve, reject) => {
      const stop = performance.now() + 15000;
      function check() {
        const input = document.querySelector('input[aria-label="Search all of Breadboard"]');
        if (input && !document.hidden && !input.disabled && !input.readOnly && !input.value) {
          const rect = input.getBoundingClientRect();
          const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
          if (document.elementFromPoint(x, y) === input) {
            const events = [];
            const onChange = event => {
              if (events.length < 16) events.push([event.type, Math.round(performance.now()), document.hidden,
                event.target === input ? "search" : event.target?.tagName]);
            };
            const kinds = ["visibilitychange", "focusin", "focusout"];
            for (const kind of kinds) document.addEventListener(kind, onChange, true);
            const forget = () => { for (const kind of kinds) document.removeEventListener(kind, onChange, true); };
            window.__qaTerminal = { input, clicked: false, edits: 0, events, forget };
            input.addEventListener("click", e => {
              window.__qaTerminal.clicked = e.isTrusted && document.activeElement === input;
            }, { once: true });
            input.addEventListener("input", e => {
              if (e.isTrusted && window.__qaTerminal?.input === input) window.__qaTerminal.edits++;
            }, { once: true });
            return resolve({ x, y, origin: performance.timeOrigin });
          }
        }
        if (performance.now() > stop) return reject(Error("Terminal search field unavailable"));
        setTimeout(check, 50);
      }
      check();
    })`);
    if (point.origin !== identity.origin) throw Error("Terminal document replaced before input");
    for (const type of ["mouseDown", "mouseUp"]) {
      page.sendInputEvent({ type, x: point.x, y: point.y, button: "left", clickCount: 1 });
    }
    const check = (phase: "focus" | "text" | "clear") => page.executeJavaScript(`new Promise((resolve, reject) => {
      const phase = ${JSON.stringify(phase)};
      const stop = performance.now() + 1500;
      function check() {
        const { input, clicked, edits } = window.__qaTerminal;
        const active = !document.hidden && document.activeElement === input && input.isConnected;
        if (active && clicked && input.value === (phase === "text" ? "local reading" : "") &&
            (phase === "focus" || edits === 1)) {
          if (phase === "text") input.select();
          if (phase === "clear") { window.__qaTerminal.forget(); delete window.__qaTerminal; }
          return resolve(true);
        }
        if (performance.now() > stop) return reject(Error("Terminal " + phase +
          " failed, clicked=" + clicked + " active=" + active + " edits=" + edits + " length=" + input.value.length +
          " connected=" + input.isConnected + " hidden=" + document.hidden + " focus=" + document.hasFocus() +
          " now=" + document.activeElement?.tagName + " timeline=" + JSON.stringify(window.__qaTerminal.events)));
        setTimeout(check, 4);
      }
      check();
    })`);
    await check("focus");
    await page.insertText("local reading");
    await check("text");
    page.sendInputEvent({ type: "keyDown", keyCode: "Backspace" });
    page.sendInputEvent({ type: "keyUp", keyCode: "Backspace" });
    await check("clear");
  }, { identity: terminal.document, url: terminal.url });
}

async function jumpPdf(app: ElectronApplication, tab: Visit) {
  await app.evaluate(async ({ webContents }, { id, url }) => {
    const doc = webContents.fromId(id);
    if (!doc || new URL(doc.getURL()).pathname !== new URL(url).pathname) throw Error("Missing PDF");
    for (const number of [60, 1]) {
      await doc.executeJavaScript(`new Promise((resolve, reject) => {
        const stop = performance.now() + 30000;
        const page = document.querySelector('.page[data-page-number="${number}"]');
        if (!page) return reject(Error("Missing PDF page"));
        const first = { hidden: document.hidden, height: innerHeight };
        page.scrollIntoView({block: "start", behavior: "instant"});
        const firstTop = page.getBoundingClientRect().top;
        function check() {
          const box = page.getBoundingClientRect();
          if (box.top < innerHeight && box.bottom > 0 && page.querySelector("canvas")?.width > 0) return resolve(true);
          if (performance.now() > stop) {
            const root = page.parentElement?.parentElement;
            return reject(Error("PDF paint timed out " + JSON.stringify({
              number: ${number}, first, firstTop, hidden: document.hidden, focused: document.hasFocus(),
              connected: page.isConnected, top: box.top, bottom: box.bottom, viewport: innerHeight,
              canvasWidth: page.querySelector("canvas")?.width ?? null, scrollTop: root?.scrollTop,
            })));
          }
          setTimeout(check, 50);
        }
        check();
      })`);
    }
  }, { id: tab.document.contents, url: tab.url });
}

// Keep page one visible (usable() waits for its canvas), but at a nonzero
// offset. A reload that silently resets the document to the top must fail.
async function pdfOffset(app: ElectronApplication, tab: Visit, set = false): Promise<number> {
  const offset = await app.evaluate(async ({ webContents }, { id, url, set }) => {
    const doc = webContents.fromId(id);
    if (!doc || doc.getURL() !== url) throw Error("Unexpected PDF before scroll check");
    return doc.executeJavaScript(`(async () => {
      const scroller = document.querySelector(".pdfViewer")?.parentElement;
      const page = scroller?.querySelector('.page[data-page-number="1"]');
      if (document.hidden || !page?.querySelector("canvas")?.width) throw Error("PDF is not ready");
      if (${set}) {
        scroller.scrollTo({ top: 96, behavior: "instant" });
        await new Promise(requestAnimationFrame);
      }
      return page.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    })()`);
  }, { id: tab.document.contents, url: tab.url, set });
  assert(Number.isFinite(offset) && (!set || offset < -20), "PDF could not hold the scroll position");
  return offset;
}

async function editNote(page: Page) {
  await page.evaluate(async () => {
    const slug = location.pathname.split("/")[2]!;
    const path = "/api/documents/reading-0?clusterSlug=" + slug;
    const before = await fetch(path);
    if (!before.ok) throw Error("Seeded note unavailable");
    const { body, revision } = await before.json();
    const text = body + "\nEdited in the session.";
    const response = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: text, baseRevision: revision }) });
    if (!response.ok || !(await (await fetch(path)).json()).body.includes("Edited in the session.")) {
      throw Error("Note edit was not saved");
    }
  });
}

// Use the signed-in search endpoint so a successful keypress cannot stand
// in for a completed search. No query is submitted to a web provider.
async function localSearch(page: Page, type: (typeof sessionSearches)[number]["type"]) {
  const task = sessionSearches.find(search => search.type === type)!;
  return page.evaluate(async ({ query, type }) => {
    const start = performance.now();
    const response = await fetch("/api/new-tab/search?q=" + encodeURIComponent(query), {
      cache: "no-store", signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw Error("Session search failed " + response.status);
    const data = await response.json();
    if (data.query !== query || data.unavailable.length ||
      !data.results.some((row: { type: string; title: string; snippet: string }) =>
        row.type === type && (type === "note" ? row.snippet.includes(query) : row.title === query))) {
      throw Error("Expected seeded " + type + " in search results");
    }
    return performance.now() - start;
  }, task);
}

const viewsOnly = process.env.BREADBOARD_QA_SESSION_VIEWS === "1";
test(viewsOnly ? "signed-in window references" : "signed-in UI session", async ({}, info) => {
  const development = info.project.name === "repo-session";
  const profileOnly = process.env.BREADBOARD_QA_SESSION_PROFILE === "1";
  const pilot = process.env.BREADBOARD_QA_SESSION_PILOT === "1";
  assert([profileOnly, pilot, viewsOnly].filter(Boolean).length <= 1);
  assert(development || !(profileOnly || pilot), "Short investigations require a repository launch");
  test.skip(process.platform !== "win32" || (development ? process.env.BREADBOARD_QA_REPO_SESSION !== "1" : !exe),
    "Use the explicit Windows session runner for the selected desktop.");
  if (development) {
    assert(!exe && process.env.BREADBOARD_QA_NO_TRACE === "1" &&
      process.env.BREADBOARD_QA_DASHBOARD_MODE === "standalone");
  }
  const tabs = Number(process.env.BREADBOARD_QA_SESSION_TABS || "8");
  assert(tabs === 8 || tabs === 26);
  const launch = resolveElectronQaHarnessLaunchOptions(development ? { mode: "development" }
    : { mode: "packaged-session", executablePath: exe! });
  const executable = launch.mode === "development" ? repoExe : launch.executablePath;
  const { reserveMb, pdf } = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import {assertWindowsCommitHeadroom} from "./desktop/scripts/commit-preflight.mjs";
    import {generatedPdf} from "./dashboard/tests/helpers/pdf-return.mjs";
    const {reserveMb} = assertWindowsCommitHeadroom({
      operation: "Desktop UI session", estimateMb: 8192 + Number(process.argv[1]) * 256,
    });
    console.log(JSON.stringify({reserveMb, pdf:(await generatedPdf()).toString("base64")}));
  `, String(tabs)], { cwd: repo, windowsHide: true, encoding: "utf8" }));
  const build = await buildId(executable, development);
  const run = development ? createQaEnvironment({
    desktopConfigProfile: "isolated-disabled", preserve: "never",
    env: { ...qaDashboardEnvironment(), BREADBOARD_QA_NATIVE_GPU: "1",
      BREADBOARD_QA_REPO_DESKTOP: "1", BREADBOARD_QA_MEASURE_UI: "1" },
  }) : createQaEnvironment({ desktopConfigProfile: "production-required", preserve: "on-failure" });
  const qa = new ElectronQaHarness(run, launch);
  const sites = await localSites();
  const output = join(qa.resultsDir, profileOnly ? "profile.json" : pilot ? "pilot.json" : viewsOnly ? "views.json" : "session.json");
  let meter: Awaited<ReturnType<typeof sessionSampler>> | undefined;
  let sampling: Promise<void> | undefined;
  let stop = false, measured = false, fault: unknown;
  const abort = new AbortController();
  const samples: Array<SessionSample & { phase: string }> = [];
  let phase = "opening";
  const actions: Record<string, boolean | number> = { switches: 0 };
  const revisits: object[] = [];
  const report: Record<string, unknown> = {
    workload: profileOnly ? "repo-profile-v1" : pilot ? "repo-pilot-v1"
      : development ? (viewsOnly ? "repo-views-v1" : "repo-ui-v1")
      : (viewsOnly ? "packaged-views-v1" : "packaged-ui-v1"),
    tabs, build, runId: run.runId, actions, revisits, samples, complete: false,
  };
  try {
    const { profile, routes } = await setup(qa, tabs, Buffer.from(pdf, "base64"));
    // The test worker must spawn no other observers after it joins this job.
    const reader = meter = await sessionSampler(repo);
    const startedAt = Date.now();
    Object.assign(report, { profile, startedAt });
    await qa.start();
    const app = qa.app.application;
    const mainPid = await qa.mainProcessPid();
    const login = await qa.dismissWelcome();
    if (new URL(login.url()).pathname === "/auth/login") {
      await signIn(login, run.bootstrap.auth, undefined, origin => qa.authenticatedHome(origin));
    }
    const page = qa.page;
    const machine = await checkLaunch(qa, executable, development);
    const origin = new URL(page.url()).origin;
    const destinations = routes.map(route => ({ ...route, url: (route.role === "site" ? sites.origin : origin) + route.url }));
    const readyAt = Date.now();
    Object.assign(report, { machine, mainPid, readyAt });
    const sample = async () => {
      const row = await reader.sample();
      samples.push({ ...row, phase });
      assert(row.processes.some(p => p.pid === mainPid), "Main process left the job");
      assert(row.commitLimitMb - row.commitTotalMb >= reserveMb, "Windows commit reserve reached");
    };
    sampling = (async () => {
      while (!stop) {
        const began = performance.now();
        await sample();
        if (!stop) await wait(Math.max(0, 1_500 - (performance.now() - began)));
      }
    })().catch(error => { fault = error; abort.abort(); });
    const until = async (minutes: number, next: string, earliest = 0) => {
      if (fault) throw fault;
      const delay = pilot ? 1_500 : Math.max(readyAt + minutes * 60_000, earliest) - Date.now();
      if (delay > 0) await wait(delay, undefined, { signal: abort.signal });
      phase = next;
    };
    const visits: Visit[] = [];
    const failed = async (tab: Visit, error: unknown): Promise<never> => {
      report.failedReturn = { role: tab.role, position: visits.length, ...(await inspectFailedReturn(app, page, tab)) };
      report.roles = await processRoles(app, origin, sites.origin).catch(() => undefined);
      throw fault ?? error;
    };
    // The first (native) page is below the unified shell. During the
    // separate visual run keep it on Plan, so both Gardens, the Terminal,
    // PDF and websites must be real guests of the captured compositor.
    if (viewsOnly) {
      const plan = destinations.findIndex(route => route.role === "plan");
      assert(plan >= 0);
      destinations.unshift(...destinations.splice(plan, 1));
    }
    await page.goto(destinations[0]!.url, { waitUntil: "domcontentloaded" });
    if (viewsOnly) await usable(app, destinations[0]!);
    else await page.getByRole("textbox", { name: "Ask anything.", exact: true }).first().waitFor({ timeout: 60_000 });
    const first = await initialTab(page);
    for (const [i, dest] of destinations.entries()) {
      if (fault) throw fault;
      const id = i === 0 ? first : (await present(page, {
        type: dest.role === "site" ? "browser" : "open", url: dest.url,
      }, i + 1)).id;
      assert(!visits.some(v => v.id === id), "Duplicate tab");
      const document = await usable(app, dest).catch(error =>
        failed({ ...dest, id, kept: false, document: { contents: -1, origin: 0 } }, error));
      visits.push({ ...dest, id, kept: false, document });
    }
    const select = async (tab: Visit) => {
      const { ms } = await present(page, { type: "activate", id: tab.id }, tabs);
      const doc = await usable(app, tab).catch(error => failed(tab, error));
      const reloaded = doc.contents !== tab.document.contents || doc.origin !== tab.document.origin;
      tab.document = doc;
      if (darkGlass && tab.role === "terminal" && !report.glass) report.glass = await verifyTerminalGlass(app, tab);
      return { presentationMs: ms, reloaded };
    };
    const finish = async () => {
      stop = true;
      await sampling;
      if (fault) throw fault;
      await sample();
      report.finishedAt = Date.now();
      assert.deepEqual(await checkLaunch(qa, executable, development), machine);
      qa.diagnostics.assertNoFatal("desktop session");
      assert.equal((await qa.shutdown()).exitCode, 0);
      report.lifetime = await reader.drained();
      report.stoppedAt = Date.now();
      measured = true;
    };
    if (viewsOnly) {
      report.roles = await processRoles(app, origin, sites.origin, true, true);
      report.views = await captureSessionViews(app, page, visits, qa.resultsDir, select, jumpPdf, development);
      return await finish();
    }
    // Playwright's focus emulation otherwise marks hidden tabs as captured.
    // Release only the driver's handle on each isolated, inactive document.
    const focusChecks = [];
    for (const [i, tab] of visits.entries()) {
      if (i === 1) await select(visits[0]!);
      const { changed, after } = await releaseFixtureFocus(app, page, tab,
        i === 0 ? "inactive-controller" : "all-background");
      assert.equal(after.captured, false);
      focusChecks.push({ id: tab.id, changed, captured: after.captured });
    }
    report.focusChecks = focusChecks;
    if (profileOnly) {
      const observations: object[] = [];
      report.observations = observations;
      for (const role of ["garden", "terminal", "pdf", "site", "settings", "plan"] as const) {
        const tab = visits.find(visit => visit.role === role)!;
        await select(tab);
        await wait(1_500, undefined, { signal: abort.signal });
        const before = await inspectSessionSurfaces(app, origin, sites.origin);
        phase = role;
        const [cpu, rendererCpu] = await Promise.all([
          inspectMainCpu(app, 20_000),
          inspectRendererCpu(app, origin, [visits[0]!.document.contents, tab.document.contents], 20_000),
        ]);
        if (fault) throw fault;
        phase = "transition";
        const after = await inspectSessionSurfaces(app, origin, sites.origin);
        observations.push({ role, id: tab.document.contents, before, after, cpu, rendererCpu });
        console.log("Finished surface measurements for", role);
      }
      return await finish();
    }
    const typed = async (tab: Visit, keep = false, draft: "" | "x" = "") => {
      const input: ComposerTiming[] = [];
      const began = performance.now();
      assert(await focusComposer(app, tab, undefined, input), "First click missed");
      const clicked = performance.now();
      assert(await checkComposerKey(app, tab, false, draft), "First key lost");
      const characterMs = performance.now() - clicked;
      if (!keep) assert(await checkComposerKey(app, tab, true, draft), "Backspace lost");
      return { ...input[0]!, clickMs: clicked - began, characterMs, prefilled: draft === "x" };
    };
    const extra: Destination = { role: "terminal", url: origin + "/terminal?fixture=3" };
    const fresh = await present(page, { type: "open", url: extra.url }, tabs + 1);
    await typeInTerminal(app, { ...extra, id: fresh.id, kept: false, document: await usable(app, extra) });
    await present(page, { type: "close", id: fresh.id }, tabs);
    await select(visits[0]!);
    actions.terminal = true;
    report.firstUseMs = Date.now() - startedAt;

    await until(5, "terminal");
    const terminal = visits.find(v => v.role === "terminal")!;
    await select(terminal);
    await typeInTerminal(app, terminal);
    const searchMs = { garden: await localSearch(page, "garden"), chat: await localSearch(page, "chat") };
    await until(8, "browse");
    const [left, right] = visits.filter(v => v.role === "site");
    await select(left!);
    assert(await clickLocalSite(app, left!, sites.origin));
    const other = { role: "site" as const, url: sites.origin + "/site/99" };
    await useSiteToolbar(app, left!, sites.origin, other.url);
    const opened = await usable(app, other);
    await useSiteToolbar(app, { ...left!, url: other.url, document: opened }, sites.origin);
    left!.document = await usable(app, left!);
    actions.back = true;
    await present(page, { type: "split-tabs", id: right!.id, targetId: left!.id, side: "right" }, tabs);
    const groupId = await page.evaluate(async () => {
      const host = globalThis as typeof globalThis & { breadboardDesktop: { getTabsState(): Promise<TabsState> } };
      return (await host.breadboardDesktop.getTabsState()).groups?.find(group => group.split)?.id;
    });
    assert(groupId, "No split view");
    await until(10, "note");
    await present(page, { type: "group-action", groupId, action: "ungroup" }, tabs);
    actions.split = true;
    await select(visits[0]!);
    // Back may have replaced the website's underlying document.
    await releaseFixtureFocus(app, page, left!, "all-background");
    await editNote(page);
    actions.note = true;
    report.searchMs = { ...searchMs, note: await localSearch(page, "note") };
    actions.searches = sessionSearches.length;
    await select(visits[1]!);
    await typed(visits[1]!, true);
    actions.draft = true;
    const pdfTab = visits.find(v => v.role === "pdf")!;
    await select(pdfTab);
    const draftLeftAt = Date.now();
    await jumpPdf(app, pdfTab);
    const expectedOffset = await pdfOffset(app, pdfTab, true);
    actions.pdf = true;

    // This local workload deliberately has no external provider, microphone
    // or live scheduler input. Never label it as agent or service evidence.
    await until(15, "composer");
    await select(visits[0]!);
    const pdfLeftAt = Date.now();
    await typed(visits[0]!);
    await until(20, "reading");
    await until(30, "pdf-return", pdfLeftAt + 15 * 60_000);
    const pdfIdleMs = Date.now() - pdfLeftAt;
    const pdfStarted = performance.now();
    const presentation = await select(pdfTab);
    const readyMs = performance.now() - pdfStarted;
    const offsetDrift = Math.abs(await pdfOffset(app, pdfTab) - expectedOffset);
    assert(offsetDrift <= 1, "PDF lost its scroll position");
    await jumpPdf(app, pdfTab);
    report.pdfReturn = { id: pdfTab.id, idleMs: pdfIdleMs, ...presentation, readyMs, offsetDrift,
      actionMs: performance.now() - pdfStarted };
    await select(visits[0]!);
    phase = "reading";
    await until(35, "minimized");
    const windowId = await app.evaluate(({ webContents }, id) => {
      const page = webContents.fromId(id);
      const owner = (page?.hostWebContents ?? page)?.getOwnerBrowserWindow();
      if (!owner) throw Error("No benchmark window");
      owner.minimize();
      return owner.id;
    }, visits[0]!.document.contents);
    await wait(500);
    const minimized = () => app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.isMinimized(), windowId);
    assert(await minimized());
    actions.minimize = true;
    await until(40, "returns", draftLeftAt + 30 * 60_000);
    assert(await minimized(), "Window restored early");
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.restore(), windowId);
    actions.restore = true;
    for (const tab of [...visits.slice(1), visits[0]!]) {
      const draft = tab.id === visits[1]!.id;
      const idleMs = draft ? Date.now() - draftLeftAt : undefined;
      const start = performance.now();
      const timings = await select(tab);
      const readyMs = performance.now() - start;
      const input = tab.role === "garden" ? await typed(tab, false, draft ? "x" : "") : undefined;
      if (tab.role === "site") assert(await clickLocalSite(app, tab, sites.origin));
      if (tab.role === "pdf") await jumpPdf(app, tab);
      if (tab.role === "terminal") await typeInTerminal(app, tab);
      revisits.push({ role: tab.role, id: tab.id, ...timings, readyMs, idleMs, input, actionMs: performance.now() - start });
    }
    phase = "switches";
    const switchMs = [];
    for (let i = 1; i <= 50; i++) {
      const start = performance.now();
      await select(visits[i % tabs]!);
      switchMs.push(performance.now() - start);
    }
    actions.switches = switchMs.length;
    report.switchMs = switchMs;
    await select(visits[0]!);
    await until(45, "end");
    await finish();
  } catch (error) {
    qa.markFailed();
    throw fault ?? error;
  } finally {
    stop = true;
    sites.close();
    try {
      try {
        await sampling;
        await qa.teardown();
      } finally { await meter?.close(); }
      report.complete = measured;
    } finally {
      writeFileSync(output, JSON.stringify(report));
      console.log("Session evidence", output);
    }
  }
});
