import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

test("Garden focus keeps empty listings stable and discovers disk changes", { timeout: 30000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    absWorkingDir: root, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { useGardenDocumentListing } from "./src/app/components/use-garden-document-listing";
      window.reads = [];
      window.statusCode = 200;
      window.payload = { documents: [], folders: ["notes"] };
      window.fetch = async (url, options) => {
        window.reads.push([url, options.cache]);
        return Response.json(window.payload, { status: window.statusCode });
      };
      function App() {
        const { documents, folders, loadingDocs, fetchDocuments } = useGardenDocumentListing("physics", false);
        React.useLayoutEffect(() => {
          window.commits = (window.commits ?? 0) + 1;
          window.refresh = fetchDocuments;
        });
        return <output>{JSON.stringify({ documents, folders, loadingDocs })}</output>;
      }
      createRoot(document.getElementById("root")).render(<App/>);
    ` },
  });
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.waitForFunction(() => document.querySelector("output")?.textContent.includes('"loadingDocs":false'));
  const commits = await page.evaluate(() => window.commits);
  const result = await page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const first = window.reads.length;
    for (let i = 0; i < 50; i++) {
      window.dispatchEvent(new Event("focus"));
      await frame();
    }
    await frame();
    return { commits: window.commits, reads: window.reads.slice(first) };
  });
  assert.equal(result.reads.length, 50);
  for (const read of result.reads) assert.deepEqual(read, ["/api/documents?clusterSlug=physics", "no-store"]);
  assert.equal(result.commits, commits, "unchanged empty listings should not trigger a render");

  const check = async (payload, manual = false) => {
    await page.evaluate(async ({ payload, manual }) => {
      window.payload = payload;
      if (manual) await window.refresh();
      else window.dispatchEvent(new Event("focus"));
    }, { payload, manual });
    await page.waitForFunction(expected => document.querySelector("output").textContent === JSON.stringify(expected),
      { ...payload, loadingDocs: false });
  };
  const doc = { slug: "note", understanding: { understood: false } };
  const folders = ["notes", "lab"];
  await check({ documents: [], folders });
  await check({ documents: [doc], folders });
  const stable = await page.evaluate(async () => {
    const before = window.commits;
    for (let i = 0; i < 10; i++) await window.refresh();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return window.commits - before;
  });
  assert.equal(stable, 0, "fresh but identical document rows must not rerender the workspace");
  const learned = { documents: [{ ...doc, understanding: { understood: true } }], folders };
  await check(learned);
  const reordered = { documents: [{ slug: "other", linkCount: 1 }, ...learned.documents], folders };
  await check(reordered);
  await check({ documents: [{ slug: "other", linkCount: 2 }, ...learned.documents], folders });
  // Hold a stale result until a later refresh has already returned.
  await page.evaluate(async latest => {
    const fetch = window.fetch;
    let release;
    window.fetch = () => new Promise(resolve => { release = resolve; });
    const slow = window.refresh();
    window.fetch = fetch;
    window.payload = latest;
    await window.refresh();
    release(Response.json({ documents: [{ slug: "stale" }], folders: [] }));
    await slow;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, learned);
  assert.deepEqual(JSON.parse(await page.locator("output").textContent()), { ...learned, loadingDocs: false });
  await page.evaluate(async () => {
    window.statusCode = 503;
    window.payload = {};
    await window.refresh();
    window.statusCode = 200;
  });
  assert.deepEqual(JSON.parse(await page.locator("output").textContent()), { ...learned, loadingDocs: false });
  await check({ documents: [], folders: ["lab", "notes"] }, true);
  await check({ documents: [], folders: [] });
  assert.deepEqual(errors, []);
});
