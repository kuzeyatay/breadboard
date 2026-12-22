import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

// Check React work and the target of navigation, not page appearance. Use
// the same launcher, search, widgets and Terminal controls as DashboardClient.
test("inactive Terminal controls ignore other tabs without losing the live command target", { timeout: 60_000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const stylesheet = path.join(root, "src/app/globals.css");
  const css = await postcss([tailwind({ base: root })]).process(readFileSync(stylesheet, "utf8"), { from: stylesheet });
  const script = await build({
    stdin: { resolveDir: path.resolve(import.meta.dirname, ".."), loader: "tsx", contents: `
      import React, { Profiler } from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
      import Launcher from "./src/app/new-tab/combined-home-launcher";
      import Controls from "./src/app/new-tab/terminal-browser-controls";
      import layout from "./src/app/new-tab/combined-home.module.css";
      import { DesktopTabIdentityContext } from "./src/app/components/use-desktop-tabs";

      const pages = Array.from({ length: 26 }, (_, i) =>
        ({ id: i + 1, generation: i + 1, title: "Test", url: location.href, loading: false }));
      const listeners = new Set();
      let state = { enabled: true, persistentShell: true, selfId: 1, activeId: 3, presentedId: 3,
        presentationRevision: 0, tabs: pages, extensions: [] };
      const commands = window.commands = [];
      window.breadboardDesktop = {
        getTabsState: async () => state,
        onTabsState(callback) { listeners.add(callback); return () => listeners.delete(callback); },
        tabs: async command => { commands.push(command); return command.type !== "browser-downloads-popover"; },
        getBrowserShortcuts: async () => [], setBrowserShortcuts: async () => true,
        getBrowserRecentSearches: async () => [], setBrowserRecentSearches: async () => true,
        getBrowserBookmarks: async () => [], setBrowserBookmarks: async () => true,
        getBrowserDownloads: async () => ({ items: [] }), onBrowserDownloads: () => () => {},
      };
      window.change = patch => flushSync(() => {
        state = structuredClone({ ...state, ...patch });
        for (const listener of listeners) listener(state);
      });
      let commits = 0;
      window.switchFifty = () => {
        commits = 0;
        commands.length = 0;
        const start = performance.now();
        for (let i = 1; i <= 50; i++) {
          const id = 3 + i % 2;
          window.change({ activeId: id, presentedId: id, presentationRevision: i });
        }
        const dismissals = commands.filter(c => c.type === "browser-toolbar-error" && !c.open).length;
        return { commits, ms: performance.now() - start, listeners: listeners.size, dismissals };
      };
      window.activate = (browser, revision) => {
        const tabs = structuredClone(pages);
        tabs[1].generation = 91;
        if (browser) tabs[1].browser = { address: "", uiVisited: true };
        window.change({ tabs, activeId: 2, presentedId: 2, presentationRevision: revision });
      };
      const data = { gardens: [], initialSearchHistory: [], addressee: "Robin", greetingOwnerKey: "1", widgetOwnerKey: "home" };
      const root = createRoot(document.querySelector("main"));
      root.render(<AppRouterContext.Provider value={{ prefetch() {}, push() {} }}>
        <DesktopTabIdentityContext.Provider value={2}>
          <Profiler id="home" onRender={() => { commits++; }}>
            <div className={layout.surface + " browser-home-widget-surface dashboard-shell"}>
              <Launcher data={data} navigation={<div data-navigation><Controls ownerKey="home" /></div>} />
            </div>
          </Profiler>
        </DesktopTabIdentityContext.Provider>
      </AppRouterContext.Provider>);
      window.closeFixture = () => { root.unmount(); return listeners.size; };
    ` },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", outfile: "home.js",
    define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
    plugins: [{ name: "unrelated-menu", setup(builder) {
      builder.onResolve({ filter: /\/side-chat-context$/ }, () => ({ path: "side-chat", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const SideChatMenuItem=()=>null;" }));
    } }],
  });
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/chromium"].find(existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); t.diagnostic(e.message); });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/terminal") return route.fulfill({ contentType: "text/html", body: "<!doctype html><main></main>" });
    if (url.pathname === "/api/browser/spotify") {
      return route.fulfill({ json: { connected: false, engine: { ready: false, deviceId: null }, playback: null, history: [] } });
    }
    if (url.pathname === "/api/browser/spotify/events") {
      return route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" });
    }
    if (url.pathname === "/api/new-tab/search") {
      return route.fulfill({ json: { query: url.searchParams.get("q"), results: [], limited: [], unavailable: [] } });
    }
    return route.fulfill({ json: { results: [], items: [], gardens: [], recommendations: [], order: [], edits: [] } });
  });
  await page.goto("http://localhost/terminal");
  await page.addStyleTag({ content: css.css + script.outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: script.outputFiles.find(file => file.path.endsWith(".js")).text });
  await page.locator('[aria-label="Search all of Breadboard"]').waitFor({ state: "attached" });
  await page.locator("[data-navigation]").waitFor({ state: "attached" });
  await page.waitForFunction(() => window.commands && typeof window.activate === "function");
  const result = await page.evaluate(() => window.switchFifty());
  t.diagnostic(JSON.stringify(result));
  await page.evaluate(() => window.activate(true, 54));
  assert.equal(await page.locator("[data-navigation]").count(), 0);
  const field = page.locator('[aria-label="Search all of Breadboard"]');
  await field.fill("A test draft");
  await page.evaluate(() => window.activate(true, 67));
  assert.equal(await field.inputValue(), "A test draft");
  await page.getByRole("button", { name: "Search the web", exact: true }).click();
  await page.waitForFunction(() => window.commands.some(c => c.type === "browser-navigate"));
  const command = await page.evaluate(() => window.commands.find(c => c.type === "browser-navigate"));
  assert.equal(command.targetTabId, 2);
  assert.equal(command.generation, 91);
  assert.equal(command.presentationRevision, 67);
  await page.evaluate(() => window.activate(false, 68));
  assert.equal(await page.locator("[data-navigation]").count(), 1);
  // A real error still needs to resize the native overlay on every revision.
  await page.getByRole("button", { name: "Downloads", exact: true }).click();
  await page.getByRole("button", { name: "Dismiss downloads error" }).waitFor();
  await page.evaluate(() => window.activate(false, 69));
  const overlay = () => page.evaluate(() => window.commands.findLast(c => c.type === "browser-toolbar-error"));
  const visible = await overlay();
  assert(visible.open && visible.bottom > 0);
  assert.deepEqual([visible.targetTabId, visible.generation, visible.presentationRevision], [2, 91, 69]);
  await page.getByRole("button", { name: "Dismiss downloads error" }).click();
  assert.equal((await overlay()).open, false);
  assert.equal(await page.evaluate(() => window.closeFixture()), 0);
  assert.deepEqual(errors, []);
  assert.equal(result.listeners, 1);
  assert.equal(result.dismissals, 0);
  assert.equal(result.commits, 0);
});
