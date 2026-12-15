import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PDFDocument, rgb } from "@cantoo/pdf-lib";
import { build } from "esbuild";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "../..");
const origin = "http://127.0.0.1:8123";
const route = "/gardens/fixture/pdf/reader";
const assets = path.join(root, "node_modules/pdfjs-dist/legacy");
const javascript = "text/javascript";

// Keep the viewer, PDF.js worker, save queue, progress indicator, interaction
// recorder and lifecycle hook intact. Replace surrounding app panels and IPC.
export async function viewerBundle(fastReturn, { progress = false, trimPdf } = {}) {
  const bundle = await build({
    absWorkingDir: root, write: false, bundle: true, platform: "browser", format: "iife",
    jsx: "automatic", outfile: "reader.js",
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}",
      ...(fastReturn === undefined ? {} : {
        "process.env.NEXT_PUBLIC_BREADBOARD_FAST_RETURN": JSON.stringify(fastReturn ? "1" : "0"),
      }),
      ...(trimPdf === undefined ? {} : {
        "process.env.NEXT_PUBLIC_BREADBOARD_TRIM_SLEEPING_PDF": JSON.stringify(trimPdf ? "1" : "0"),
      }),
      "process.env.NEXT_PUBLIC_BREADBOARD_PERF_TRACE": '"1"' },
    stdin: { loader: "tsx", resolveDir: root, contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import Viewer from "./src/app/gardens/[clusterSlug]/pdf/[slug]/pdf-viewer-client";
      import NavigationProgress from "./src/app/components/navigation-progress";
      import { pdfSaveQueue } from "./src/lib/pdf-save-client";
      ${progress ? `import { RestoreAttempt } from "../desktop/src/main/tab-lifecycle.ts";
      window.RestoreAttempt = RestoreAttempt;` : ""}
      const state = { selfId:1, activeId:1, visibleIds:[1], tabs:[], enabled:true };
      if (${Boolean(progress)}) {
        state.persistentShell = true;
        state.tabs = [{ id: 1, generation: 1 }];
      }
      const listeners = new Set();
      window.breadboardDesktop = {
        tabs: async command => {
          if (command.type === "page-loading" && command.id === 1 && command.documentGeneration === 1) {
            // In persistent mode the desktop shell owns the progress bar.
            window.shellPending = command.pending;
          }
          if (command.type === "restore-ready" && command.id === 1 && command.documentGeneration === 1 &&
              command.ticket === window.readyRetry?.ticket) {
            window.readyRetry.pageReady();
          }
          return true;
        }, getTabsState: async () => state,
        onTabsState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      };
      window.requestRestoreHint = attempt => {
        window.readyRetry = attempt;
        state.restoreTicket = attempt.ticket;
        for (const listener of listeners) listener({ ...state });
      };
      window.setCovered = covered => {
        state.activeId = covered ? 2 : 1;
        state.visibleIds = [state.activeId];
        for (const listener of listeners) listener({ ...state });
      };
      window.renderedPages = [];
      window.simulatePendingSave = () => {
        const queue = pdfSaveQueue("/api/documents/reader/source-pdf?clusterSlug=fixture");
        window.finishedSaving = queue.enqueue(() => new Promise(resolve => {
          window.releaseSave = () => resolve(new Uint8Array([0]));
        }));
      };
      createRoot(document.getElementById("root")).render(<><NavigationProgress />
        <Viewer viewerUserId={7} clusterSlug="fixture" clusterName="Fixture" documentSlug="reader" title="Reader" /></>);
    ` },
    plugins: [{ name: "surrounding-ui", setup(builder) {
      builder.onResolve({ filter: /^(next\/(navigation|link)|@\/app\/components\/(pdf-assistant|pdf-tools-panel|pdf-print-preview|fastread-reader|navbar-flower-wind|navbar-path))$/ },
        args => ({ path: args.path, namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({
        loader: "jsx", resolveDir: root, contents: args.path === "next/navigation"
          ? "export const useRouter=()=>({}), usePathname=()=>location.pathname, useSearchParams=()=>new URLSearchParams(location.search);"
          : args.path.endsWith("/pdf-assistant")
            ? 'export default function Assistant(){return <aside hidden data-pdf-assistant-idle="true"/>;}'
            : "export default function Panel(){return null;}",
      }));
    } }],
  });
  return bundle.outputFiles.find(file => file.path.endsWith(".js")).text;
}

export async function generatedPdf() {
  const pdf = await PDFDocument.create();
  const timestamp = new Date("2026-01-01T00:00:00Z");
  pdf.setCreationDate(timestamp);
  pdf.setModificationDate(timestamp);
  for (let n = 1; n <= 64; n++) {
    const page = pdf.addPage([400, 550]);
    page.drawRectangle({ x: 0, y: 0, width: 400, height: 550, color: rgb(0.1, n / 80, 0.6) });
  }
  return Buffer.from(await pdf.save());
}

export async function isolatedBrowser() {
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/chromium"].find(file => fs.existsSync(file));
  return chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
}

export async function exercisePdfReturn(browser, bytes, js, { readyRetry = false, cacheProbe } = {}) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1100, height: 780 } });
  try {
    const errors = [];
    context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
    let documentReads = 0, writes = 0;
    const modules = new Map([
      ["pdf.mjs", "build/pdf.min.mjs"], ["pdf.worker.mjs", "build/pdf.worker.min.mjs"],
      ["viewer-source.mjs", "web/pdf_viewer.mjs"], ["pdf_viewer.css", "web/pdf_viewer.css"],
    ]);
    // Every request, including worker module imports, is answered in memory.
    // No HTTP server, profile, credentials, file uploads or external access.
    await context.route("**/*", async intercept => {
      const req = intercept.request(), url = new URL(req.url());
      const send = (contentType, body) => intercept.fulfill({ contentType, body });
      if (url.origin !== origin) return intercept.abort();
      if (url.pathname === route) return send("text/html", `<!doctype html><meta charset="utf-8">
        <style>#viewerContainer{position:absolute;top:185px;bottom:0;left:0;width:720px;overflow:auto}</style>
        <div id="root"></div><script src="/reader.js"></script>`);
      if (url.pathname === "/reader.js") return send(javascript, js);
      if (url.pathname === "/api/documents/reader/source-pdf") {
        if (req.method() === "PUT") { writes++; return intercept.fulfill({ json: {} }); }
        documentReads++;
        return send("application/pdf", bytes);
      }
      if (url.pathname === "/api/pdf-reading-position") return intercept.fulfill({ json: { page: 3 } });
      if (url.pathname === "/api/pdfjs/pdf_viewer.mjs") {
        // A passive observer of PDF.js render completion, independent of the
        // synchronous return value of the app's restore() method.
        return send(javascript, `
          export * from "./viewer-source.mjs";
          import {EventBus as Base} from "./viewer-source.mjs";
          export class EventBus extends Base {
            constructor(...args) {
              super(...args);
              this.on("pagerendered", e => {
                if (!e.error && !e.cssTransform && !e.isDetailView)
                  window.renderedPages.push({ page:e.pageNumber, at:performance.now() });
              });
            }
          }`);
      }
      const module = modules.get(url.pathname.slice("/api/pdfjs/".length));
      if (module) return send(module.endsWith(".css") ? "text/css" : javascript, fs.readFileSync(path.join(assets, module)));
      return intercept.fulfill({ json: {} });
    });
    async function fresh() {
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      await page.goto(origin + route);
      await page.waitForFunction(() => window.__breadboardTabLifecycle !== undefined);
      return page;
    }
    const waitForPage = async (page, number) => {
      await page.waitForFunction(n => {
        const canvas = document.querySelector('.page[data-page-number="' + n + '"] canvas');
        if (!canvas?.width || !window.renderedPages.some(event => event.page === n)) return false;
        const bounds = canvas.getBoundingClientRect();
        const container = document.getElementById("viewerContainer").getBoundingClientRect();
        const ready = bounds.bottom > container.top && bounds.top < container.bottom &&
          document.querySelector('[aria-label="Page number"]:enabled')?.value === String(n) &&
          (window.RestoreAttempt ? window.shellPending === false :
            document.querySelector('[role="progressbar"]')?.getAttribute("aria-busy") === "false") &&
          window.__breadboardTabLifecycle.snapshot()?.page === n;
        if (ready) window.readyCheckAt = performance.now();
        return ready;
      }, number);
    };
    const capture = page => page.evaluate(() => window.__breadboardTabLifecycle.snapshot());
    const first = await fresh();
    await waitForPage(first, 3);
    if (cacheProbe) {
      const sample = await cacheProbe(first, n => waitForPage(first, n));
      assert.equal(documentReads, 1);
      assert.equal(writes, 0);
      assert.deepEqual(errors, []);
      return sample;
    }
    await first.getByRole("button", { name: "Turn pages" }).click();
    await first.getByRole("button", { name: "Zoom in" }).click();
    const number = first.getByLabel("Page number");
    await number.fill("37");
    await number.press("Enter");
    await waitForPage(first, 37);
    await first.evaluate(() => {
      const container = document.getElementById("viewerContainer");
      container.scrollBy(64, 82);
    });
    await waitForPage(first, 37);
    const record = await capture(first);
    assert.match(record.anchor, /^90:[1-9]\d*$/);
    assert.ok(record.offset < -10);
    const vetoed = await first.evaluate(async () => {
      const api = window.__breadboardTabLifecycle;
      window.simulatePendingSave();
      window.setCovered(true);
      const blocked = api.snapshot() == null && !api.setSleeping(true);
      window.releaseSave();
      await window.finishedSaving;
      return blocked;
    });
    assert.equal(vetoed, true);
    // The upload resolves before React commits the new save-state indicator.
    await waitForPage(first, 37);
    const resumed = await first.evaluate(() => {
      const slept = window.__breadboardTabLifecycle.setSleeping(true);
      window.setCovered(false);
      return { slept, woke: !document.documentElement.dataset.breadboardSleeping };
    });
    assert.deepEqual(resumed, { slept: true, woke: true });
    assert.equal(writes, 1);
    await first.close();

    const second = await fresh();
    const restored = await second.evaluate(async ({ record, readyRetry }) => {
      const api = window.__breadboardTabLifecycle;
      if (window.RestoreAttempt) {
        const attempt = new window.RestoreAttempt();
        if (readyRetry) window.requestRestoreHint(attempt);
        window.probes = [];
        for await (const reason of attempt.probes()) {
          window.probes.push(reason);
          if (api.restore(record)) return true;
        }
        return false;
      }
      for (const delay of [0, 40, 80, 160, 320, 500, 750, 1000, 1500]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (api.restore(record)) return true;
      }
      return false;
    }, { record, readyRetry });
    assert.equal(restored, true);
    await waitForPage(second, 37);
    const current = await capture(second);
    assert.equal(current.page, record.page);
    assert.equal(current.anchor, record.anchor);
    assert.ok(Math.abs(current.offset - record.offset) <= 2);
    assert.equal(current.zoom, record.zoom);
    const sample = await second.evaluate(() => {
      const restore = window.__breadboardPerformance.records().find(r => r.feature === "document-restore");
      const renderedAt = window.renderedPages.find(r => r.page === 37)?.at;
      return {
        outcome: restore?.outcome, probeToApplyMs: restore?.durationMs,
        ...(window.probes ? { probes: window.probes } : {}),
        navigationToRenderedMs: renderedAt, navigationToReadyCheckMs: window.readyCheckAt,
        renderToReadyCheckMs: window.readyCheckAt - renderedAt,
      };
    });
    assert.equal(sample.outcome, "usable");
    assert.ok(sample.navigationToRenderedMs > 0 && sample.navigationToReadyCheckMs >= sample.navigationToRenderedMs);
    await second.evaluate(() => {
      window.addEventListener("pointerdown", event => {
        if (event.isTrusted) window.firstDown = performance.now();
      }, { capture: true, once: true });
    });
    await second.getByRole("button", { name: "Next", exact: true }).click();
    await waitForPage(second, 38);
    const inputToReadyMs = await second.evaluate(() => window.readyCheckAt - window.firstDown);
    assert.ok(inputToReadyMs >= 0);
    await second.close();

    const third = await fresh();
    await waitForPage(third, 3);
    await third.getByLabel("Page number").fill("11");
    assert.equal(await third.evaluate(saved => window.__breadboardTabLifecycle.restore(saved), record), false);
    assert.equal(await third.getByLabel("Page number").inputValue(), "11");
    assert.equal(documentReads, 3);
    assert.deepEqual(errors, []);
    return { generatedBytes: bytes.length, ...sample, inputToReadyMs };
  } finally {
    await context.close();
  }
}
