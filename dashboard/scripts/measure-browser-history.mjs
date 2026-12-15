// node dashboard/scripts/measure-browser-history.mjs [--baseline HEAD] [--runs 3] [--panes 12] [--check]
// Compare the production React panel in fresh headless contexts. "shared" uses
// the baseline's eager drawer with the current store and row indexing. The
// drawer slide animation, Electron IPC and OS/GPU commit are outside this test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: {
  baseline: { type: "string", default: "HEAD" }, runs: { type: "string", default: "3" },
  panes: { type: "string", default: "12" },
  check: { type: "boolean" }, executable: { type: "string" },
} });
const runs = Number(values.runs);
assert(Number.isSafeInteger(runs) && runs > 0, "Provide a positive number of runs");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const baseline = git("rev-parse", "--verify", "--end-of-options", values.baseline + "^{commit}").trim();
const variants = ["baseline", "shared", "current"];
const panes = Number(values.panes), visits = 5000;
assert(Number.isSafeInteger(panes) && panes > 0, "Provide a positive number of panes");
const globals = readFileSync(join(root, "src/app/globals.css"), "utf8");
const styles = globals.slice(globals.indexOf(".browser-tool-panel {"), globals.indexOf(".browser-terminal-drawer .bb-terminal-drawer-surface {"));
assert(styles.includes(".browser-library-list {") && !styles.includes("url("));

const entry = `
import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserHistoryPanel } from "./src/app/browser/browser-history-panel";
const items = Array.from({ length: ${visits} }, (_, i) => ({
  url: "https://example.test/visits/" + i, title: "Website number " + i, visitedAt: 1740000000000 - i * 1000,
}));
const searches = { items: [], ready: true, error: null };
const stats = window.probe = { reads: 0 };
window.breadboardDesktop = {
  async getBrowserHistory() { stats.reads++; return structuredClone({ items, error: null }); },
  onBrowserHistoryChanged: () => () => {}, browserHistoryCommand: async () => true,
};
function App() {
  const [start, open] = useState(null);
  useLayoutEffect(() => {
    if (start === null) return;
    const elapsed = () => performance.now() - start;
    const commitMs = elapsed();
    const first = document.querySelector('[data-active=true] .browser-library-row a');
    if (!first || first.href !== items[0].url) throw Error("The first commit lacks the first history entry");
    requestAnimationFrame(() => {
      const rect = first.getBoundingClientRect();
      if (!rect.height || !first.contains(document.elementFromPoint(rect.x + 20, rect.y + 20)))
        throw Error("The first history link failed hit testing");
      const layoutMs = elapsed();
      // The second callback allows a paint between the two frame boundaries.
      requestAnimationFrame(() => { stats.open = { commitMs, layoutMs, nextFrameMs: elapsed() }; });
    });
  }, [start]);
  return <><button id="open" onClick={e => { if (e.isTrusted) open(e.timeStamp); }}>History</button>
    <main>{Array.from({ length: ${panes} }, (_, i) => <BrowserHistoryPanel key={i}
      active={i === 0 && start !== null} searches={searches} navigate={async () => {}} closeButton={null} />)}</main></>;
}
window.mount = () => createRoot(document.querySelector("#app")).render(<App />);
`;

async function bundle(variant) {
  const result = await build({
    absWorkingDir: root, stdin: { contents: entry, resolveDir: root, loader: "jsx" },
    bundle: true, minify: true, jsx: "automatic", platform: "browser", target: "es2022",
    define: { "process.env.NODE_ENV": '"production"' }, outdir: "inline", write: false,
    plugins: [{ name: "history-revision", setup(builder) {
      builder.onLoad({ filter: /[\\/]browser[\\/](?:browser-history(?:-store)?|use-browser-history|browser-history-panel)\.tsx?$/ }, ({ path }) => {
        const name = basename(path);
        if (variant === "current" || (variant === "shared" && name !== "browser-history-panel.tsx")) return;
        return { contents: git("show", baseline + ":dashboard/src/app/browser/" + name), loader: name.endsWith("tsx") ? "tsx" : "ts" };
      });
    } }],
  });
  return { js: result.outputFiles.find(file => file.path.endsWith(".js")).text,
    css: result.outputFiles.find(file => file.path.endsWith(".css")).text };
}

async function sample(browser, variant, files) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.route("**/*", route => route.abort());
    await page.setContent('<!doctype html><div id="app"></div>');
    await page.addStyleTag({ content: `*{box-sizing:border-box} main{position:relative;width:600px;height:720px}
      body{font:14px sans-serif;--font-source-sans:sans-serif;--font-schibsted:sans-serif}.sr-only{display:none}${styles}${files.css}` });
    await page.addScriptTag({ content: files.js });
    const cdp = await page.context().newCDPSession(page);
    async function memory() {
      await cdp.send("HeapProfiler.collectGarbage");
      const { usedSize } = await cdp.send("Runtime.getHeapUsage");
      const { nodes } = await cdp.send("Memory.getDOMCounters");
      const dom = await page.evaluate(() => ({ reads: window.probe.reads, rows: document.querySelectorAll(".browser-library-row").length }));
      return { bytes: usedSize, nodes, ...dom };
    }
    const empty = await memory();
    await page.evaluate(() => window.mount());
    const expectedRows = panes * 100;
    await page.waitForFunction(count => window.probe.reads > 0 &&
      document.querySelectorAll(".browser-library-row").length === count, expectedRows);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const closed = await memory();
    assert.equal(closed.rows, expectedRows);
    await page.locator("#open").click();
    await page.waitForFunction(() => window.probe.open, undefined, { timeout: 5000 });
    const click = await page.evaluate(() => window.probe.open);
    const opened = await memory();
    assert.equal(opened.rows, panes * 100);
    assert.equal(opened.reads, closed.reads, "First opening required another history read");
    return { variant, empty, closed, opened, click };
  } finally {
    await page.close();
    assert.deepEqual(errors, []);
  }
}

const bundles = {};
for (const variant of variants) bundles[variant] = await bundle(variant);
if (values.check) console.log({ baseline, variants, panes, visits });
else {
  const { chromium } = await import("playwright-core");
  const executablePath = values.executable ?? [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(existsSync);
  const browser = await chromium.launch({ executablePath, headless: true });
  const samples = [];
  try {
    for (let run = 0; run < runs; run++) {
      for (let i = 0; i < variants.length; i++) {
        const variant = variants[(run + i) % variants.length];
        samples.push({ run: run + 1, ...await sample(browser, variant, bundles[variant]) });
      }
    }
    console.log(JSON.stringify({ baseline, chromium: browser.version(), panes, visits, samples }, null, 2));
  } finally { await browser.close(); }
}
