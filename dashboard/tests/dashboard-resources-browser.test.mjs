import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("the browser honors covered, split and arriving shell states without overwriting the first input", async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    absWorkingDir: root, write: false, bundle: true, platform: "browser", format: "iife", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_BREADBOARD_PRESENTED_WORK": '"1"',
      "process.env.NEXT_PUBLIC_BREADBOARD_PERF_TRACE": '"1"' },
    stdin: { loader: "tsx", resolveDir: root, contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { useTabLifecycle } from "./src/app/components/use-tab-lifecycle";
      import { presentedInterval } from "./src/lib/presented-work";
      const state = { selfId: 1, activeId: 1, visibleIds: [1], tabs: [], enabled: true };
      const listeners = new Set();
      window.breadboardDesktop = {
        tabs: async () => true, getTabsState: async () => state,
        onTabsState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      };
      window.setPane = (activeId, visibleIds) => {
        Object.assign(state, { activeId, visibleIds });
        for (const listener of listeners) listener({ ...state });
      };
      window.reads = 0;
      const app = createRoot(document.getElementById("root"));
      function App() {
        useTabLifecycle({
          snapshot: () => ({ version: 1, revision: "settings:7", offset: window.scrollY }),
          restore: record => { window.scrollTo(0, record.offset); return true; },
        });
        React.useEffect(() => presentedInterval(() => window.reads++, 30, { focus: true }).stop, []);
        return <main style={{ height: 3000 }}><input placeholder="Fixture" /></main>;
      }
      app.render(<App/>);
      window.dispose = () => { app.unmount(); return listeners.size; };
    ` },
  });
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(file => fs.existsSync(file));
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  async function mount() {
    await page.goto("http://fixture.invalid/settings");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.waitForFunction(() => window.__breadboardTabLifecycle && window.reads > 0);
  }
  async function outcomes() {
    const records = await page.evaluate(() => window.__breadboardPerformance.records());
    assert.doesNotMatch(JSON.stringify(records), /settings:7|fixture\.invalid/);
    return records.map(record => [record.feature, record.outcome]);
  }
  await mount();
  const record = await page.evaluate(() => {
    window.scrollTo(0, 170);
    return window.__breadboardTabLifecycle.snapshot();
  });
  assert.equal(record.offset, 170);
  const covered = await page.evaluate(() => {
    window.setPane(2, [2]);
    return { reads: window.reads, hidden: document.hidden, sleeping: window.__breadboardTabLifecycle.setSleeping(true) };
  });
  assert.equal(covered.hidden, false);
  assert.equal(covered.sleeping, true);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => window.reads), covered.reads);
  const resumed = await page.evaluate(() => {
    window.setPane(2, [1, 2]);
    window.dispatchEvent(new Event("focus"));
    return [window.reads, window.__breadboardTabLifecycle.setSleeping(true)];
  });
  assert.deepEqual(resumed, [covered.reads + 1, false]);
  assert.deepEqual(await outcomes(), [
    ["document-sleep", "usable"], ["document-wake", "usable"], ["document-sleep", "cancelled"],
  ]);
  assert.equal(await page.evaluate(() => {
    window.setPane(2, [2]);
    const before = window.reads;
    window.setPane(1, [2]);
    return window.reads - before;
  }), 1);
  assert.equal(await page.evaluate(() => window.dispose()), 0);
  await mount();
  assert.deepEqual(await page.evaluate(state => [window.__breadboardTabLifecycle.restore(state), window.scrollY], record), [true, 170]);
  assert.deepEqual(await outcomes(), [["document-restore", "usable"]]);
  await mount();
  await page.getByPlaceholder("Fixture").pressSequentially("a");
  assert.equal(await page.evaluate(state => window.__breadboardTabLifecycle.restore(state), record), false);
  assert.deepEqual(await outcomes(), [["document-restore", "cancelled"]]);
  assert.equal(await page.getByPlaceholder("Fixture").inputValue(), "a");
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  assert.deepEqual(errors, []);
});
