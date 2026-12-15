import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { ElectronApplication } from "playwright";
import { processRoles, type Visit } from "./residency";

const local = createRequire(__filename);
const { identify, interval, timeline } = local("./idle-renderers.cjs");
const { graphicsAllocations } = local("./graphics-allocations.cjs");
const { totals } = local("../../desktop/tests/helpers/tab-resource-sampling.cjs");
type Reader = { sample(): Promise<{ sampledAt: number; sampleElapsedMs: number }> };
type Phase = "garden" | "terminal" | "minimized" | "restored";

// Only the two generated local Terminal fixtures get WebGL draw counters.
// Install after the untraced window and restore the prototype before switching.
const startDraws = `(() => {
  const proto = WebGL2RenderingContext.prototype;
  const draw = proto.drawArrays;
  let calls = 0;
  if (window.__qaFinishDraws) throw Error("Draw counter already installed");
  proto.drawArrays = function(...args) { calls++; return Reflect.apply(draw, this, args); };
  window.__qaFinishDraws = () => {
    proto.drawArrays = draw;
    delete window.__qaFinishDraws;
    return calls;
  };
})()`;

async function inspect(app: ElectronApplication, visits: Visit[], active: Visit, phase: Phase) {
  const docs = visits.map(v => ({
    ...v.document, url: v.url, role: v.role, label: (v === active ? phase === "minimized" ? "minimized" :
      "visible" : v.kept ? "kept" : "background") + "-" + v.role,
  }));
  assert.equal(new Set(docs.map(d => d.contents)).size, 26);
  return app.evaluate(async ({ app, webContents }, docs) => {
    if (app.isPackaged || process.env.BREADBOARD_QA_MODE !== "1") throw Error("Disposable QA only");
    return Promise.all(docs.map(async doc => {
      const guest = webContents.fromId(doc.contents);
      if (!guest || guest.isDestroyed() || guest.isCrashed()) throw Error("Missing QA page");
      const expected = new URL(doc.url), actual = new URL(guest.getURL());
      if (!["localhost", "127.0.0.1", "[::1]"].includes(expected.hostname) ||
          actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
          (doc.role === "terminal" && actual.searchParams.get("fixture") !== expected.searchParams.get("fixture"))) {
        throw Error("Unexpected QA page");
      }
      const state = await guest.executeJavaScript(`({
        origin: performance.timeOrigin, hidden: document.hidden, focused: document.hasFocus(),
        canvases: document.getElementsByTagName("canvas").length,
        animated: document.getAnimations().filter(a => a.playState === "running").length
      })`);
      if (state.origin !== doc.origin) throw Error("Replaced QA page");
      return { pid: guest.getOSProcessId(), label: doc.label, role: doc.role, captured: guest.isBeingCaptured(),
        throttled: guest.getBackgroundThrottling(), hidden: !!state.hidden, focused: !!state.focused,
        canvases: Number(state.canvases), animated: Number(state.animated) };
    }));
  }, docs);
}

export async function measureActivity(app: ElectronApplication, visits: Visit[], active: Visit,
  phase: Phase, reader: Reader, sites: string, dir: string, reserveMb: number, windowId: number) {
  const origin = new URL(visits[0]!.url).origin;
  const check = () => processRoles(app, origin, sites, true, true);
  const checkWindow = async () => {
    const minimized = await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.isMinimized(), windowId);
    assert.equal(minimized, phase === "minimized", "Benchmark window changed state");
    return minimized;
  };
  const sample = async () => {
    await checkWindow();
    const raw = await reader.sample();
    assert(totals(raw).freeCommitMiB >= reserveMb, "Windows reserve reached during activity measurement");
    return raw;
  };
  const terminals = visits.filter(tab => tab.role === "terminal").map(tab => tab.document);
  assert.equal(terminals.length, 2);
  const draws = (start: boolean) => app.evaluate(async ({ webContents }, { terminals, script }) =>
    Promise.all(terminals.map(async doc => {
      const guest = webContents.fromId(doc.contents);
      if (!guest || await guest.executeJavaScript("performance.timeOrigin") !== doc.origin)
        throw Error("Missing Terminal");
      return guest.executeJavaScript(script);
    })), { terminals, script: start ? startDraws : "window.__qaFinishDraws()" });
  await wait(6000);
  const minimized = await checkWindow();
  const before = await check();
  const pages = await inspect(app, visits, active, phase);
  const roles = identify(before, pages);
  assert.equal(before.gpuPids.length, 1);
  const first = await sample();
  await wait(12000);
  const last = await sample();
  const clean = interval(before, roles, first, last);

  // Exclude trace setup, file output, parsing and memory dumps from both CPU
  // intervals. The raw traces never leave the disposable fixture directory.
  const path = join(dir, "timeline-" + phase + ".json");
  await draws(true);
  await app.evaluate(({ contentTracing }) => contentTracing.startRecording({
    included_categories: ["devtools.timeline", "disabled-by-default-devtools.timeline"],
    excluded_categories: ["*"], trace_buffer_size_in_kb: 65536,
  }));
  let traced, durationMs;
  try {
    const a = await sample();
    const start = performance.now();
    await wait(12000);
    durationMs = Math.round(performance.now() - start);
    traced = interval(before, roles, a, await sample());
  } finally {
    await app.evaluate(({ contentTracing }, path) => contentTracing.stopRecording(path), path);
  }
  const terminalDraws: number[] = await draws(false);
  assert(terminalDraws.every(n => Number.isSafeInteger(n) && n >= 0));
  const events = timeline(JSON.parse(readFileSync(path, "utf8")).traceEvents, roles);
  const dump = join(dir, "alloc-" + phase + ".json");
  let allocation;
  for (const delay of [6000, 10000]) {
    await app.evaluate(({ contentTracing }) => contentTracing.startRecording({
      included_categories: ["disabled-by-default-memory-infra"], excluded_categories: ["*"],
      memory_dump_config: { triggers: [{ mode: "detailed", periodic_interval_ms: 1200 }] },
      trace_buffer_size_in_kb: 65536,
    }));
    await wait(delay);
    await app.evaluate(({ contentTracing }, path) => contentTracing.stopRecording(path), dump);
    const entries = JSON.parse(readFileSync(dump, "utf8")).traceEvents;
    const dumps = entries.filter((e: { args?: { dumps?: unknown } }) => e.args?.dumps);
    console.log("Memory samples", phase, delay, entries.length, dumps.length,
      dumps.filter((e: {pid: number}) => e.pid === before.gpuPids[0]).length);
    if (!dumps.length && delay === 6000) continue;
    allocation = graphicsAllocations(entries, before.gpuPids[0], roles, before.rendererPids);
    break;
  }
  assert(allocation);
  await checkWindow();
  const after = await check();
  const final = await inspect(app, visits, active, phase);
  assert.deepEqual(identify(after, final), roles);
  assert.deepEqual(final.map(p => p.pid), pages.map(p => p.pid));
  for (const { pid } of roles) {
    assert(before.creation[pid] && before.creation[pid] === after.creation[pid], "A renderer or GPU process changed");
  }
  const states = (rows: typeof pages) => rows.map(({ pid, role, ...page }) => page);
  return { phase, minimized, durationMs, clean, traced, events, terminalDraws, before: states(pages), after: states(final), allocation };
}
