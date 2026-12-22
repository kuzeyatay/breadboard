import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

test("unrelated selections skip page chrome but preserve live ownership, progress and guard state", async t => {
  const script = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx", contents: `
      import { Profiler, useState } from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import Title from "./src/app/components/desktop-title-bar";
      import Progress from "./src/app/components/navigation-progress";
      import Guard from "./src/app/components/anchored-tab-navigation-guard";
      import Shortcut from "./src/app/components/browser-shortcut";
      import NavbarPath from "./src/app/components/navbar-path";
      import NewTabGreeting from "./src/app/new-tab/new-tab-greeting";
      import { DesktopTabIdentityContext } from "./src/app/components/use-desktop-tabs";
      import { getDesktopTabsSnapshot } from "./src/lib/desktop-browser-tabs";
      import { usePageLoading } from "./src/app/components/use-page-loading";
      const tabs = Array.from({ length: 26 }, (_, i) => ({
        id: i + 1, generation: i + 1, title: "Page " + (i + 1), url: location.href, loading: false
      }));
      let state = { enabled: true, persistentShell: true, activeId: 1, presentedId: 1, selfId: 1,
        tabs, extensions: [], presentationRevision: 0 };
      const listeners = new Set();
      const commands = window.commands = [];
      window.breadboardDesktop = {
        getTabsState: async () => state,
        tabs: async command => { commands.push(command); return command.type !== "navigation-check"; },
        onTabsState(callback) { listeners.add(callback); return () => listeners.delete(callback); },
      };
      window.pushStateUpdate = patch => flushSync(() => {
        state = structuredClone({ ...state, ...patch });
        for (const listener of listeners) listener(state);
      });
      const commits = { title: 0, progress: 0, guard: 0, shortcut: 0, path: 0, greeting: 0 };
      const record = key => { commits[key]++; };
      window.switchFifty = (background = false) => {
        for (const key of Object.keys(commits)) commits[key] = 0;
        for (let n = 1; n <= 50; n++) {
          const id = n % 2 + (background ? 3 : 1);
          window.pushStateUpdate({ activeId: id, presentedId: id, presentationRevision: n, navigationPending: n % 2 === 0 });
        }
        return { ...commits, revision: getDesktopTabsSnapshot().presentationRevision, listeners: listeners.size };
      };
      window.editTab = (id, patch) => window.pushStateUpdate({
        tabs: state.tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab)
      });
      function Pending() {
        const [busy, setBusy] = useState(false);
        window.busy = value => flushSync(() => setBusy(value));
        usePageLoading(busy);
        return null;
      }
      function App() {
        const [identity, setIdentity] = useState(undefined);
        window.identity = value => flushSync(() => setIdentity(value));
        return <DesktopTabIdentityContext.Provider value={identity}>
          <Profiler id="title" onRender={record}><Title /></Profiler>
          <Profiler id="progress" onRender={record}><Progress /></Profiler>
          <Profiler id="guard" onRender={record}><Guard /></Profiler>
          <Profiler id="shortcut" onRender={record}><Shortcut /></Profiler>
          <Profiler id="path" onRender={record}>
            <NavbarPath beforeLeave={() => new Promise(resolve => { window.allowLeave = resolve; })} />
          </Profiler>
          <Profiler id="greeting" onRender={record}><NewTabGreeting addressee="Robin" /></Profiler>
          <Pending />
        </DesktopTabIdentityContext.Provider>;
      }
      const root = createRoot(document.querySelector("main"));
      root.render(<App />);
      window.closeFixture = () => { root.unmount(); return listeners.size; };
    ` },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", outfile: "ui.js",
    define: { "process.env.NODE_ENV": '"development"' },
    plugins: [{ name: "test-router", setup(builder) {
      builder.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "fixture" }));
      builder.onResolve({ filter: /^\.\/side-chat-context$/ }, () => ({ path: "side-chat", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({ contents: path === "side-chat"
        ? "export const SideChatMenuItem=()=>null;"
        : `export const usePathname = () => location.pathname;
           export const useSearchParams = () => new URLSearchParams(location.search);
           window.routes = [];
           const router = window.router = { push: href => window.routes.push(href), replace() {} };
           export const useRouter = () => router;` }));
    } }],
  });
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/chromium"].find(existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
  await page.goto("http://localhost/fixture");
  await page.addStyleTag({ content: script.outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: script.outputFiles.find(file => file.path.endsWith(".js")).text });
  await page.waitForFunction(() => window.commands?.some(c => c.type === "page-loading" && c.id === 1));
  const result = await page.evaluate(() => window.switchFifty());
  t.diagnostic(JSON.stringify(result));
  const background = await page.evaluate(() => {
    window.pushStateUpdate({ activeId: 3, presentedId: 3 });
    const counts = window.switchFifty(true);
    window.pushStateUpdate({ activeId: 1, presentedId: 1, presentationRevision: 51 });
    return counts;
  });
  t.diagnostic(JSON.stringify({ background }));
  assert.equal(await page.locator(".desktop-title-bar").getAttribute("aria-hidden"), "true");
  await page.evaluate(() => {
    window.editTab(1, { anchored: true });
    window.router.push("/guarded");
    window.editTab(1, { anchored: false });
    window.router.push("/ordinary");
    window.pushStateUpdate({ enabled: false });
  });
  assert.deepEqual(await page.evaluate(() => window.routes), ["/ordinary"]);
  assert.equal(await page.evaluate(() => window.commands.filter(c => c.type === "navigation-check").length), 1);
  assert.equal(await page.getByLabel("Open Browser").count(), 0);
  await page.evaluate(() => {
    window.pushStateUpdate({ enabled: true });
    window.identity(2);
    window.editTab(2, { generation: 61 });
    window.busy(true);
  });
  await page.waitForFunction(() => window.commands.some(c => c.type === "page-loading" && c.id === 2 &&
    c.documentGeneration === 61 && c.pending));
  await page.evaluate(() => {
    window.pushStateUpdate({ restoreTicket: 73 });
    window.busy(false);
  });
  await page.waitForFunction(() => window.commands.some(c => c.type === "restore-ready" && c.ticket === 73 &&
    c.id === 2 && c.documentGeneration === 61));
  // The pane is bound to 2 while the enclosing page belongs to 1. Capture
  // the generation and revision on click, before a slow save can finish.
  const forward = page.getByRole("button", { name: "Forward", exact: true });
  await page.evaluate(() => window.editTab(2, { terminalForward: true }));
  await page.evaluate(() => window.pushStateUpdate({ presentationRevision: 58 }));
  await forward.click();
  await page.evaluate(() => {
    window.editTab(2, { generation: 62, terminalForward: false });
    window.pushStateUpdate({ presentationRevision: 59 });
    window.allowLeave(true);
  });
  await page.waitForFunction(() => window.commands.some(c => c.type === "forward"));
  assert.deepEqual(await page.evaluate(() => window.commands.find(c => c.type === "forward")),
    { type: "forward", targetTabId: 2, generation: 61, presentationRevision: 58 });
  assert.equal(await forward.isDisabled(), true);
  await page.evaluate(() => window.pushStateUpdate({ persistentShell: false, navigationPending: false }));
  assert.equal(await page.getByRole("tab").count(), 26);
  assert.equal(await page.getByLabel("Open Browser").count(), 1);
  assert.equal(await page.evaluate(() => window.closeFixture()), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(background, { title: 0, progress: 0, guard: 0, shortcut: 0, path: 0, greeting: 0, revision: 50, listeners: 1 });
  assert.deepEqual(result, { ...background, greeting: 50 });
});
