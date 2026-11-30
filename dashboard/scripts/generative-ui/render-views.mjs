// Renders the companions from a usefulness run so they can be looked at.
//
//   node --experimental-strip-types scripts/generative-ui/render-views.mjs [--results qa/generative-ui/usefulness-results.json] [--content <Garden content dir>]
//
// Each shown view and photo strip is mounted with the production OpenUiAnswer
// component under its question and answer, at the chat column's width and at
// the width of an "Ask here" card, and saved as a PNG next to the results.
// Reading a flow log does not show whether a view is any good; this does.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : fallback);
const resultsFile = path.resolve(flag("--results", path.join(root, "..", "qa", "generative-ui", "usefulness-results.json")));
const outDir = path.join(path.dirname(resultsFile), "renders");
// Garden figures are served by the app from the Garden content directory; here they are read from it directly.
const contentPath = flag("--content", process.env.QUARTZ_CONTENT_PATH ?? "");
fs.mkdirSync(outDir, { recursive: true });

const { photosProgram } = await import("../../src/lib/generative-ui/companion-decision.ts");
const { rows } = JSON.parse(fs.readFileSync(resultsFile, "utf8"));
const views = rows.flatMap((row) => {
  const program = row.build?.outcome === "shown" ? row.build.program : row.photos?.length ? photosProgram(row.photos) : null;
  return program ? [{ id: row.id, question: row.question, program }] : [];
});
if (!views.length) {
  console.log("Nothing to render: the run showed no views or photos.");
  process.exit(0);
}

const bundle = await build({
  bundle: true, write: false, outdir: "out", platform: "browser", format: "iife", jsx: "automatic",
  alias: { "@": path.join(root, "src") }, logLevel: "silent",
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "empty", ".png": "dataurl", ".svg": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: {
    resolveDir: root, loader: "tsx", contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client';
      import OpenUiAnswer from './src/app/components/hermes/openui-answer';
      const view = window.__view;
      const resource = { schemaVersion: 1, kind: 'openui-answer', renderer: 'openui-answer', id: 'openui:qa', title: 'QA', createdAt: new Date().toISOString(), actions: [], data: { program: view.program } };
      createRoot(document.getElementById('root')).render(
        <main style={{ width: view.width, margin: '0 auto', padding: 16 }}>
          <p style={{ font: '600 14px system-ui', margin: '0 0 12px' }}>{view.question}</p>
          <OpenUiAnswer resource={resource} />
        </main>);
    `,
  },
});
const script = bundle.outputFiles.find((file) => file.path.endsWith(".js")).text;
const libraryCss = bundle.outputFiles.filter((file) => file.path.endsWith(".css")).map((file) => file.text).join("\n");
const stylesheet = path.join(root, "src/app/globals.css");
const appCss = (await postcss([tailwindcss({ base: root })]).process(fs.readFileSync(stylesheet, "utf8"), { from: stylesheet })).css;

const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  for (const view of views) {
    for (const [label, width] of [["chat", 720], ["ask-here", 588]]) {
      const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
      // Photo lookups by the view itself go to the app's API; here they have no server.
      await page.route("**/api/openui/**", (route) => route.fulfill({ json: {} }));
      await page.route(/^http:\/\/qa\.local\/[^/]+\/assets\//, (route) => {
        const file = path.join(contentPath, decodeURIComponent(new URL(route.request().url()).pathname));
        return contentPath && fs.existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
      });
      await page.route("http://qa.local/", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
      await page.goto("http://qa.local/");
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setContent(`<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>${appCss}\n${libraryCss}</style></head><body><div id="root"></div></body></html>`);
      await page.evaluate((value) => { window.__view = value; }, { ...view, question: view.question.slice(0, 200), width });
      await page.addScriptTag({ content: script });
      await page.waitForSelector("[data-openui-answer]", { timeout: 15_000 });
      // Cards mount in idle slots and photos load from the network.
      await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const overflow = await page.evaluate(() => {
        const card = document.querySelector("[data-openui-answer]");
        return card ? card.scrollWidth - card.clientWidth : 0;
      });
      const file = path.join(outDir, `${view.id}-${label}.png`);
      await page.locator("main").screenshot({ path: file });
      console.log(`${view.id} ${label}: ${path.relative(process.cwd(), file)}${overflow > 1 ? ` (overflows by ${overflow}px)` : ""}${errors.length ? ` errors: ${errors.join("; ")}` : ""}`);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
