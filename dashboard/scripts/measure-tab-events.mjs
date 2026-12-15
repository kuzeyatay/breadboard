// node dashboard/scripts/measure-tab-events.mjs <new-report.json>
// One isolated renderer, actual desktop preload, generated tab state only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const prefix = "breadboard-tab-events-";
const root = path.resolve(import.meta.dirname, "../..");

async function launch() {
  const { build } = await import("esbuild");
  const { assertWindowsCommitHeadroom } = await import("../../desktop/scripts/commit-preflight.mjs");
  const out = process.argv[2];
  assert(out && !fs.existsSync(out), "Use a new report path");
  assertWindowsCommitHeadroom({ operation: "Desktop tab event comparison", estimateMb: 2048 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    await build({ entryPoints: [path.join(root, "desktop/src/preload/preload.ts")],
      outfile: path.join(dir, "preload.cjs"), format: "iife", bundle: true, external: ["electron"], platform: "node" });
    await build({ entryPoints: [path.join(root, "dashboard/src/lib/desktop-tab-events.ts")],
      outfile: path.join(dir, "events.js"), bundle: true, globalName: "tabEvents", platform: "browser" });
    fs.writeFileSync(path.join(dir, "page.html"), '<!doctype html><meta charset="utf-8"><body><script src="events.js"></script>');
    const electron = createRequire(path.join(root, "desktop/package.json"))("electron");
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(electron, [import.meta.filename, dir, "--user-data-dir=" + path.join(dir, "profile")],
      { env, windowsHide: true, stdio: "inherit" });
    const [exit] = await once(child, "exit");
    assert.equal(exit, 0, "Tab event renderer failed");
    const report = fs.readFileSync(path.join(dir, "results.json"), "utf8");
    console.log(JSON.parse(report).medians);
    fs.writeFileSync(out, report, { flag: "wx" });
  } finally {
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith(prefix)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

async function record({ app, BrowserWindow }) {
  const dir = process.argv[2];
  assert(path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith(prefix));
  app.setPath("userData", path.join(dir, "profile"));
  const timeout = setTimeout(() => app.exit(1), 90000);
  try {
    await app.whenReady();
    const window = new BrowserWindow({ show: false, webPreferences: {
      preload: path.join(dir, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false,
    } });
    await window.loadFile(path.join(dir, "page.html"));
    const page = window.webContents;
    const pid = page.getOSProcessId();
    const cpu = () => {
      assert.equal(page.getOSProcessId(), pid);
      const n = app.getAppMetrics().find(p => p.pid === pid)?.cpu.cumulativeCPUUsage;
      assert(Number.isFinite(n));
      return n;
    };
    const tabs = Array.from({ length: 26 }, (_, i) => ({ id: i + 1, generation: 1, title: "Test tab " + i,
      url: "http://127.0.0.1/" + i, loading: false, pageLoading: false, anchored: false, highlighted: false,
      ...(i >= 17 ? { browser: { address: "http://127.0.0.1/" + i, zoomPercent: 100, pageReady: true,
        canGoBack: false, canGoForward: false, terminalOpen: false, uiVisited: true } } : {}) }));
    const events = 120;
    const listeners = 5;
    const state = { tabs, enabled: true, selfId: 1, persistentShell: true, presentationStatus: "presented",
      groups: [], savedGroups: [], extensions: [], savedPasswords: [], navigationPending: false };
    async function run(shared) {
      await page.executeJavaScript(`(() => {
        const last = Array(${listeners}).fill(0);
        const subscriptions = [];
        let crossed = 0;
        const bridge = { onTabsState(listener) {
          return window.breadboardDesktop.onTabsState(state => { crossed++; listener(state); });
        } };
        let done;
        window.checked = new Promise(resolve => { done = resolve; });
        const subscribe = ${shared} ? callback => tabEvents.listenToTabState(bridge, callback)
          : callback => bridge.onTabsState(callback);
        for (let i = 0; i < last.length; i++) {
          subscriptions.push(subscribe(s => {
            if (s.tabs.length !== 26 || s.activeId !== 1 + last[i] % 2 ||
                ++last[i] !== s.presentationRevision) throw Error("Lost or reordered tab update");
            if (last[i] === ${events} && last.every(n => n === ${events})) {
              subscriptions.forEach(stop => stop());
              done({ last, crossed });
            }
          }));
        }
      })()`);
      const from = cpu();
      const start = performance.now();
      for (let i = 0; i < events; i++) {
        const id = 1 + i % 2;
        page.mainFrame.send("breadboard:tabs-state", { ...state, activeId: id, presentedId: id,
          visibleIds: [id], presentationRevision: i + 1 });
      }
      const { last, crossed } = await page.executeJavaScript("window.checked");
      const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
      const cpuMs = Math.round((cpu() - from) * 1e6) / 1000;
      assert.deepEqual(last, Array(listeners).fill(events));
      assert.equal(crossed, events * (shared ? 1 : listeners));
      assert(cpuMs >= 0);
      return { shared, elapsedMs, cpuMs, crossed };
    }
    await run(false);
    await run(true);
    const trials = [];
    for (let i = 0; i < 10; i++) {
      for (const shared of i % 2 ? [true, false] : [false, true]) trials.push({ pair: i, ...await run(shared) });
    }
    const medians = [false, true].map(shared => {
      const rows = trials.filter(t => t.shared === shared);
      const median = k => {
        const sorted = rows.map(r => r[k]).sort((a, b) => a - b);
        return (sorted[4] + sorted[5]) / 2;
      };
      return { shared, elapsedMs: median("elapsedMs"), cpuMs: median("cpuMs") };
    });
    fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({
      electron: process.versions.electron, events, listeners, trials, medians,
    }, null, 2) + "\n");
    window.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  } finally {
    clearTimeout(timeout);
  }
}

if (process.versions.electron) {
  const electron = await import("electron");
  void record(electron).catch(error => { console.error(error); electron.app.exit(1); });
} else await launch();
