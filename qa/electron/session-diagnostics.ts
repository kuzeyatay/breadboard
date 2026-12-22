import type { ElectronApplication } from "playwright";
import { processRoles } from "./residency";

// Keep this out of timed comparisons. Profile V8 in the *QA main process*
// through its in-process inspector. No debugger port or live profile access.
export async function inspectMainCpu(app: ElectronApplication, durationMs: number) {
  return app.evaluate(async (_, delay) => {
    if (!process.argv.includes("--breadboard-qa") || process.env.BREADBOARD_QA_MODE !== "1" ||
        process.env.BREADBOARD_QA_MEASURE_UI !== "1" || !process.argv.includes("--breadboard-dev")) {
      throw Error("Expected an isolated repository QA launch");
    }
    const inspector = process.getBuiltinModule("node:inspector/promises");
    const session = new inspector.Session();
    session.connect();
    try {
      await session.post("Profiler.enable");
      await session.post("Profiler.setSamplingInterval", { interval: 2000 });
      await session.post("Profiler.start");
      await new Promise(resolve => setTimeout(resolve, delay));
      const { profile } = await session.post("Profiler.stop");
      // Only report first-party file names, function names and aggregate
      // counts. Attribute native calls to the nearest application caller.
      const frames = new Map(profile.nodes.map(node => [node.id, node]));
      const parents = new Map<number, number>();
      for (const node of profile.nodes) for (const id of node.children ?? []) parents.set(id, node.id);
      const own = new Map<string, number>();
      const callers = new Map<string, number>();
      for (const node of profile.nodes) {
        const n = node.hitCount ?? 0;
        if (!n) continue;
        let frame: typeof node | undefined = node;
        let category = "other";
        while (frame) {
          const { functionName, url, lineNumber } = frame.callFrame;
          const source = url.replaceAll("\\", "/").match(/\/dist\/(main|shared)\/([\w./-]+\.js)$/);
          if (source) {
            const fn = /^[\w .<>$-]{1,90}$/.test(functionName) ? functionName : "anonymous";
            category = source[2] + ":" + (lineNumber + 1) + " " + fn;
          } else if (frame === node) {
            if (["(idle)", "(program)", "(garbage collector)"].includes(functionName)) category = functionName;
            else if (url.startsWith("node:")) category = "node";
            else if (url.startsWith("electron:")) category = "electron";
          }
          if (frame === node) own.set(category, (own.get(category) ?? 0) + n);
          if (source) {
            callers.set(category, (callers.get(category) ?? 0) + n);
            break;
          }
          frame = frames.get(parents.get(frame.id) ?? -1);
        }
      }
      const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 25);
      return { intervalUs: profile.endTime - profile.startTime, samples: profile.samples?.length,
        own: top(own), firstParty: top(callers) };
    } finally { session.disconnect(); }
  }, durationMs);
}

// Inspect only a disposable account's local surfaces, in a separate run.
// No URLs, document content, network payloads or screenshots enter the dump.
export async function inspectSessionSurfaces(app: ElectronApplication, origin: string, sites: string) {
  const processes = await processRoles(app, origin, sites, true, true);
  const counters = await app.evaluate(async ({ app, webContents }, { origin, sites }) => {
    if (!process.argv.includes("--breadboard-qa") || process.env.BREADBOARD_QA_MODE !== "1" ||
        process.env.BREADBOARD_QA_MEASURE_UI !== "1") throw Error("Expected an isolated QA launch");
    const metrics = app.getAppMetrics().map((m: {
      pid: number; cpu: { cumulativeCPUUsage: number }; memory: { privateBytes?: number };
    }) => ({
      pid: m.pid, cpu: m.cpu.cumulativeCPUUsage, privateKiB: m.memory.privateBytes,
    }));
    const documents = await Promise.all(webContents.getAllWebContents().map(async (page: {
      id: number; isDestroyed(): boolean; isCrashed(): boolean; getURL(): string;
      getOSProcessId(): number; executeJavaScript(source: string): Promise<unknown>;
      getType(): string; getBackgroundThrottling(): boolean; isBeingCaptured(): boolean;
    }) => {
      if (page.isDestroyed() || page.isCrashed()) return null;
      const location = URL.parse(page.getURL());
      if (!location || (location.origin !== origin && location.origin !== sites &&
          !(location.protocol === "file:" && location.pathname.endsWith("/window-shell/index.html")))) return null;
      const info = { id: page.id, pid: page.getOSProcessId(), type: page.getType(),
        throttling: page.getBackgroundThrottling(), captured: page.isBeingCaptured() };
      const counters = await Promise.race([
        page.executeJavaScript(`(() => {
          performance.setResourceTimingBufferSize(2000);
          const sizes = {};
          const requests = {};
          const known = new Set(["chat-sessions", "swarm", "knowledge-graph", "quartz-graph-preview",
            "thought-topology", "chat-notifications", "agent-activity", "hermes", "documents", "auth"]);
          for (const e of performance.getEntriesByType("resource")) {
            const type = e.initiatorType === "script" ? "script" :
              ["fetch", "xmlhttprequest"].includes(e.initiatorType) ? "fetch" : "other";
            const bucket = sizes[type] ??= { count: 0, bytes: 0, transfer: 0 };
            bucket.count++;
            bucket.bytes += e.decodedBodySize || 0;
            bucket.transfer += e.transferSize || 0;
            if (type !== "fetch") continue;
            const url = new URL(e.name);
            const route = url.pathname.split("/")[2];
            const key = route === "chat-notifications" && url.searchParams.get("unread") === "1"
              ? "chat-notifications-unread" : known.has(route) ? route :
              url.searchParams.has("_rsc") ? "rsc" : url.pathname.startsWith("/api/") ? "api" : "other";
            const request = requests[key] ??= { count: 0, bytes: 0, transfer: 0 };
            request.count++;
            request.bytes += e.decodedBodySize || 0;
            request.transfer += e.transferSize || 0;
          }
          const canvases = Array.from(document.querySelectorAll("canvas"));
          // The ambient governor pauses CSS animations and seeks their currentTime
          // on each tick. Record those too, without reading any page text.
          const effects = document.getAnimations();
          const animations = Object.create(null);
          const pausedAnimations = Object.create(null);
          let runningAnimations = 0;
          for (const animation of effects) {
            if (animation.playState !== "running" && animation.playState !== "paused") continue;
            const name = animation instanceof CSSAnimation ? animation.animationName : "";
            const label = /^[a-zA-Z0-9_-]{1,120}$/.test(name) ? name :
              animation instanceof CSSTransition ? "transition" : "other";
            if (animation.playState === "running") {
              animations[label] = (animations[label] || 0) + 1;
              runningAnimations++;
            } else {
              const target = animation.effect?.target;
              const group = pausedAnimations[label] ??= { count: 0, visible: 0, elapsedMs: 0 };
              group.count++;
              if (target?.checkVisibility?.({ opacityProperty: true, visibilityProperty: true,
                contentVisibilityAuto: true })) group.visible++;
              if (typeof animation.currentTime === "number") group.elapsedMs += Math.round(animation.currentTime);
            }
          }
          const tabs = window.__breadboardTabsSnapshot?.state;
          const presentation = tabs ? {
            self: tabs.selfId, selected: tabs.activeId, visible: tabs.visibleIds,
            presented: tabs.presentedId, preparing: tabs.preparingNewTab,
          } : null;
          return {
            hidden: document.hidden, presentation, nodes: document.getElementsByTagName("*").length,
            jsHeap: performance.memory?.usedJSHeapSize, canvases: canvases.length,
            canvasPixels: canvases.reduce((n, c) => n + c.width * c.height, 0), sizes, requests,
            canvasGroups: canvases.reduce((groups, c) => {
              const label = c.width + "x" + c.height;
              groups[label] = (groups[label] || 0) + 1;
              return groups;
            }, {}),
            runningAnimations, animations, pausedAnimations,
            broski: canvases.filter(c => c.getAttribute("aria-label")?.startsWith("Broski")).length,
            wallpapers: canvases.filter(c => c.hasAttribute("data-ambient-canvas")).length,
            notificationCards: document.querySelectorAll(".bb-toast-card").length,
            desktopPageCards: document.querySelectorAll('html[data-breadboard-desktop="true"] .bb-page-toast-host .bb-toast-card').length,
            desktopPageCanvases: document.querySelectorAll('html[data-breadboard-desktop="true"] .bb-page-toast-host canvas').length,
            overlayCards: document.querySelectorAll(".bb-desktop-toast-host .bb-toast-card").length,
          };
        })()`).catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), 2_000)),
      ]);
      return { ...info, counters };
    }));
    const gpu = app.getGPUFeatureStatus();
    return { at: Date.now(), main: process.memoryUsage(), metrics, documents: documents.filter(Boolean),
      gpu: { webgl: gpu.webgl, webgl2: gpu.webgl2, raster: gpu.rasterization, compositor: gpu.gpu_compositing } };
  }, { origin, sites });
  return { ...processes, ...counters };
}

// This only attaches to the selected local QA documents. Do not retain source
// code, URLs, input, titles or a trace. Discard samples outside application JS.
export async function inspectRendererCpu(
  app: ElectronApplication, origin: string, ids: number[], durationMs: number,
) {
  return app.evaluate(async ({ webContents }, { origin, ids, durationMs }) => {
    if (!process.argv.includes("--breadboard-qa") || !process.argv.includes("--breadboard-dev") ||
        process.env.BREADBOARD_QA_MODE !== "1" || process.env.BREADBOARD_QA_MEASURE_UI !== "1" ||
        new URL(origin).hostname !== "127.0.0.1") throw Error("Expected an isolated repository QA launch");
    const measured = new Set<number>();
    return Promise.all(Array.from(new Set(ids), async id => {
      const guest = webContents.fromId(id);
      if (!guest || guest.isDestroyed() || guest.isCrashed() || URL.parse(guest.getURL())?.origin !== origin) {
        return { id, skipped: "outside Dashboard" };
      }
      const pid = guest.getOSProcessId();
      if (measured.has(pid)) return { id, pid, skipped: "same renderer" };
      measured.add(pid);
      const client = guest.debugger;
      if (client.isAttached()) return { id, pid, skipped: "already attached" };
      type CpuNode = {
        id: number; hitCount?: number; children?: number[];
        callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
      };
      async function metrics() {
        const { metrics } = await client.sendCommand("Performance.getMetrics") as {
          metrics: { name: string; value: number }[];
        };
        return Object.fromEntries(metrics.filter(m => [
          "Timestamp", "LayoutCount", "RecalcStyleCount", "LayoutDuration", "RecalcStyleDuration",
          "ScriptDuration", "TaskDuration", "TaskOtherDuration", "ThreadTime", "ProcessTime", "JSHeapUsedSize",
        ].includes(m.name)).map(m => [m.name, m.value]));
      }
      client.attach("1.3");
      try {
        await client.sendCommand("Performance.enable");
        await client.sendCommand("Profiler.enable");
        await client.sendCommand("Profiler.setSamplingInterval", { interval: 3_000 });
        const before = await metrics();
        await client.sendCommand("Profiler.start");
        await new Promise(resolve => setTimeout(resolve, durationMs));
        const { profile } = await client.sendCommand("Profiler.stop") as {
          profile: { nodes: CpuNode[]; startTime: number; endTime: number };
        };
        const after = await metrics();
        const delta = Object.fromEntries(Object.entries(before).flatMap(([name, value]) => {
          const end = after[name];
          return end === undefined ? [] : [[name, end - value]];
        }));
        const frames = new Map(profile.nodes.map(node => [node.id, node]));
        const parents = new Map<number, number>();
        for (const n of profile.nodes) for (const c of n.children ?? []) parents.set(c, n.id);
        const counts = new Map<string, number>();
        for (const node of profile.nodes) {
          if (!node.hitCount) continue;
          let current: CpuNode | undefined = node;
          const chain: string[] = [];
          while (current && chain.length < 3) {
            const { functionName, url, lineNumber, columnNumber } = current.callFrame;
            if (["(idle)", "(program)", "(garbage collector)"].includes(functionName)) {
              chain.push(functionName);
              break;
            }
            if (url.startsWith(origin + "/_next/static/chunks/")) {
              const chunk = url.slice(url.lastIndexOf("/") + 1).split("?")[0] ?? "";
              if (/^[A-Za-z0-9._-]{1,120}\.js$/.test(chunk)) {
                const fn = /^[\w .<>$-]{1,60}$/.test(functionName) ? functionName : "anonymous";
                chain.push(chunk + ":" + (lineNumber + 1) + ":" + (columnNumber + 1) + " " + fn);
              }
            }
            current = frames.get(parents.get(current.id) ?? -1);
          }
          const key = chain.join(" <- ") || "other";
          counts.set(key, (counts.get(key) ?? 0) + node.hitCount);
        }
        return { id, pid, delta, intervalUs: profile.endTime - profile.startTime,
          top: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 30) };
      } finally {
        if (client.isAttached()) client.detach();
      }
    }));
  }, { origin, ids, durationMs });
}
