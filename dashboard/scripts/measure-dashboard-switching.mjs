// Run from the repository root with a fresh output filename. No actual
// desktop, OS input, accounts, remote servers or installed profile are used.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { build } from "esbuild";
import { gardenReads } from "../tests/helpers/garden-reads.mjs";
import { viewerBundle, generatedPdf, isolatedBrowser, exercisePdfReturn } from "../tests/helpers/pdf-return.mjs";

const root = path.resolve(import.meta.dirname, "..");
const output = process.argv[2];
if (!output || fs.existsSync(output)) throw Error("Provide a new report path");
const round = value => Math.round(value * 100) / 100;
const quantile = (values, q) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1];

// Measure the actual workspace's read callbacks independently of the React
// render. Keep payloads, scheduling and service delays identical between arms.
const row = { id: 8, user_id: 7, isOwn: true, active: false, updated_at: "first", latestAssistantVersion: null };
const messages = Array.from({ length: 256 }, (_, index) => ({ index, content: "x".repeat(4096) }));
async function selectedChat(enabled, state = "idle") {
  const selected = { ...row, active:state !== "idle" };
  const summary = JSON.stringify({ sessions:[selected] });
  const detail = JSON.stringify({ sessions:[{ ...selected, messages }] });
  const requests = [];
  let start, previousTranscript;
  const reader = gardenReads(async (url, { signal }) => {
    start ??= performance.now();
    const rail = url.includes("summary=1");
    requests.push(rail ? "rail" : "transcript");
    if (!rail) {
      if (previousTranscript) assert.equal(previousTranscript.aborted, true);
      previousTranscript = signal;
    }
    await wait(rail ? 25 : 35, undefined, { signal });
    return new Response(rail ? summary : detail);
  }, "8", enabled, { initialRows:state === "knownActive" ? [selected] : [] });
  try {
    const data = await reader.readSummary(new URLSearchParams("summary=1"));
    reader.rows.current = data.sessions;
    assert.equal(await reader.loadChatTranscript(8), true);
    const ms = performance.now() - start;
    assert.equal(reader.rows.current[0].messages.at(-1).index, 255);
    assert.deepEqual(requests, state === "becameActive" && enabled
      ? ["rail", "transcript", "transcript"] : ["rail", "transcript"]);
    return round(ms);
  } finally { reader.dispose(); }
}

// A covered Electron guest can still have document.hidden === false. Use
// actual polling, sleep and activity hooks in a Chromium renderer. Only the
// shell signals and the API response are simulated.
async function paneBundle(enabled) {
  const flag = JSON.stringify(enabled ? "1" : "0");
  const bundle = await build({
    absWorkingDir: root, write: false, bundle: true, format: "iife", platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_BREADBOARD_PRESENTED_WORK": flag,
      "process.env.NEXT_PUBLIC_BREADBOARD_CACHE_BOUNDS": flag, "process.env.NEXT_PUBLIC_BREADBOARD_PERF_TRACE": '"1"' },
    stdin: { loader: "tsx", resolveDir: root, contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { useTabLifecycle } from "./src/app/components/use-tab-lifecycle";
      import { useAgentActivity } from "./src/app/new-tab/use-agent-activity";
      import { presentedInterval } from "./src/lib/presented-work";
      import { prefetchHermesSessionDetail as prefetch, cachedHermesSessionDetail as cached } from "./src/lib/hermes/session-client";
      import { cacheWeight } from "./src/lib/cache-weight";
      const listeners = new Set();
      const state = { selfId:1, activeId:1, visibleIds:[1], tabs:[], enabled:true };
      window.breadboardDesktop = {
        tabs: async () => true, getTabsState: async () => state,
        onTabsState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      };
      function pane(activeId, visibleIds) {
        Object.assign(state, { activeId, visibleIds });
        for (const listener of listeners) listener({ ...state });
      }
      window.reads = 0;
      let clicks = 0;
      function App() {
        const [count, setCount] = React.useState(0);
        const activity = useAgentActivity();
        useTabLifecycle({ snapshot: () => ({ version:1, revision:"settings:7", offset:0 }), restore: () => true });
        React.useEffect(() => presentedInterval(() => window.reads++, 30, { focus:true }).stop, []);
        return <button style={{ width:180, height:50 }} data-active={activity.captured_at} onClick={event => {
          if (!event.isTrusted) throw Error("Expected trusted first click");
          window.clickAt = performance.now();
          setCount(++clicks);
        }}>{count}</button>;
      }
      window.cycle = async mode => {
        document.activeElement?.blur();
        pane(2, [2]);
        const before = window.reads;
        if (mode === "sleep" && !window.__breadboardTabLifecycle.setSleeping(true)) throw Error("Sleep rejected");
        await new Promise(resolve => setTimeout(resolve, 80));
        const hidden = window.reads - before;
        await new Promise(resolve => requestAnimationFrame(resolve));
        window.startAt = performance.now();
        pane(mode === "split" ? 2 : 1, mode === "split" ? [1,2] : [1]);
        window.dispatchEvent(new Event("focus"));
        if (document.hidden || document.documentElement.dataset.breadboardSleeping) throw Error("Pane not awake");
        return hidden;
      };
      window.response = async expected => {
        for (let frame=0;frame<60;frame++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          if (document.querySelector("button")?.textContent === String(expected)) {
            const now = performance.now();
            return [now - window.startAt, now - window.clickAt];
          }
        }
        throw Error("Lost first click");
      };
      window.transcripts = async () => {
        const surface = "garden_chat";
        const ids = Array.from({length:12}, (_,index) => String(index + 1));
        for (const id of ids) await prefetch(surface, id);
        const warm = ids.map(id => cached(surface, id)).filter(Boolean);
        const bytes = warm.reduce((n, item) => n + cacheWeight(item), 0);
        const start = performance.now();
        const opened = await prefetch(surface, "1");
        return { count:warm.length, bytes, revisitMs:performance.now()-start, length:opened.messages[0].text.length };
      };
      createRoot(document.getElementById("root")).render(<App/>);
    ` },
  });
  return bundle.outputFiles[0].text;
}

async function panes(browser, js) {
  const page = await browser.newPage({ serviceWorkers:"block", viewport: { width:1100, height:780 } });
  page.setDefaultTimeout(5000);
  let transcriptCalls = 0;
  const errors = [];
  const transcript = JSON.stringify({ session: { messages: [{ text:"x".repeat(524288) }] } });
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.route("**/*", async intercept => {
      const url = new URL(intercept.request().url());
      if (url.pathname === "/settings") return intercept.fulfill({ contentType:"text/html", body:'<div id="root"></div>' });
      if (url.pathname === "/api/agent-activity") return intercept.fulfill({ json:{ captured_at:"ok", providers:{} } });
      if (url.pathname.startsWith("/api/hermes/sessions/")) {
        transcriptCalls++;
        return intercept.fulfill({ contentType:"application/json", body:transcript });
      }
      return intercept.abort();
    });
    await page.goto("http://fixture.invalid/settings");
    await page.addScriptTag({ content:js });
    await page.waitForFunction(() => window.reads && document.querySelector("button").dataset.active === "ok");
    let clicks = 0;
    const handoffs = [];
    for (let i=0;i<5;i++) for (const mode of ["resident","split","sleep"]) {
      const hidden = await page.evaluate(mode => window.cycle(mode), mode);
      await page.mouse.click(40, 30);
      const [handoff, input] = await page.evaluate(count => window.response(count), ++clicks);
      assert.ok(handoff >= input && input >= 0);
      handoffs.push({ mode, hidden, handoff:round(handoff), input:round(input) });
    }
    const cache = await page.evaluate(() => window.transcripts());
    assert.equal(cache.length, 524_288);
    assert.deepEqual(errors, []);
    return { handoffs, cache:{ ...cache, revisitMs:round(cache.revisitMs), transcriptCalls } };
  } finally { await page.context().close(); }
}

function summarize(rows) {
  const values = rows.flatMap(row => row.handoffs);
  const stats = ns => ({ p50:quantile(ns, 0.5), p95:quantile(ns, 0.95) });
  return {
    handoffs: Object.fromEntries(["resident","split","sleep"].map(mode => {
      const trials = values.filter(item => item.mode === mode);
      return [mode, { hiddenReads:trials.reduce((n,item) => n + item.hidden, 0),
        handoff:stats(trials.map(item => item.handoff)), input:stats(trials.map(item => item.input)) }];
    })),
    chat:stats(rows.map(row => row.chatMs)),
    cacheRevisit:stats(rows.map(row => row.cache.revisitMs)),
    pdfReady:stats(rows.map(row => row.pdf.navigationToReadyCheckMs)),
    pdfInput:stats(rows.map(row => row.pdf.inputToReadyMs)),
  };
}

if (process.argv.includes("--chat-only")) {
  const samples = [];
  const pairs = Number(process.argv.find(arg => arg.startsWith("--pairs="))?.slice(8) ?? 5);
  if (!Number.isInteger(pairs) || pairs < 1 || pairs > 100) throw Error("Expected 1–100 pairs");
  for (let pair=0;pair<=pairs;pair++) {
    for (const index of pair === 0 ? [0,0] : pair % 2 ? [0,1] : [1,0]) {
      const treatment = pair === 0 ? "unchanged" : index ? "candidate" : "control";
      samples.push({ pair, treatment, chatMs:await selectedChat(Boolean(index)),
        knownActiveMs:await selectedChat(Boolean(index), "knownActive"),
        becameActiveMs:await selectedChat(Boolean(index), "becameActive") });
    }
  }
  fs.writeFileSync(output, JSON.stringify({ node:process.version, samples }) + "\n", { flag:"wx" });
  console.log(samples);
  process.exit(0);
}

const bytes = await generatedPdf();
const scripts = [];
for (const enabled of [false,true]) scripts.push({ pdf:await viewerBundle(enabled), pane:await paneBundle(enabled) });
const browser = await isolatedBrowser();
const report = { node:process.version, browser:browser.version(), samples:[] };
try {
  for (let pair=0;pair<=5;pair++) {
    for (const index of pair === 0 ? [0,0] : pair % 2 ? [0,1] : [1,0]) {
      const treatment = pair === 0 ? "unchanged" : index ? "candidate" : "control";
      const pdf = await exercisePdfReturn(browser, bytes, scripts[index].pdf);
      const chatMs = await selectedChat(Boolean(index));
      const pane = await panes(browser, scripts[index].pane);
      if (index) assert.equal(pane.handoffs.reduce((n,item) => n + item.hidden, 0), 0);
      report.samples.push({ pair, treatment, pdf, chatMs, ...pane });
      console.log(pair, treatment, round(pdf.navigationToReadyCheckMs), round(pdf.inputToReadyMs), chatMs);
    }
  }
  report.summary = Object.fromEntries(["unchanged","control","candidate"].map(arm =>
    [arm, summarize(report.samples.filter(row => row.treatment === arm))]));
  console.log(JSON.stringify(report.summary));
} finally {
  await browser.close();
  fs.writeFileSync(output, JSON.stringify(report) + "\n", { flag:"wx" });
}

