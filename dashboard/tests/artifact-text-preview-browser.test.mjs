import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");

test("the viewer starts only the matching validation chunk alongside the read and ignores a late preview", { timeout: 60_000 }, async t => {
  const bundle = await build({
    absWorkingDir: root, write: false, metafile: true, bundle: true, splitting: true, format: "esm",
    platform: "browser", outdir: "fixture", jsx: "automatic", tsconfig: "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import {createRoot} from "react-dom/client";
      import Viewer from "./src/app/components/hermes/artifact-viewer";
      import {readArtifactTextPreview} from "./src/lib/hermes/artifact-text-preview";
      window.readPreview = readArtifactTextPreview;
      const root = createRoot(document.querySelector("main"));
      window.show = (renderer, version) => root.render(<Viewer artifact={{
        id: "fixture", kind: "text", renderer, version, title: "Test", filename: "test.txt",
        previewAvailable: true, downloadAvailable: true, conversationId: "owner", metadata: {},
        status: "ready", mimeType: "text/plain",
      }} onClose={() => {}} />);
      window.show("text", 1);
    ` },
    plugins: [{ name: "unrelated-editors", setup(b) {
      b.onResolve({ filter: /^next\/dynamic$/ }, () => ({ path: "dynamic", namespace: "fixture" }));
      b.onResolve({ filter: /(?:artifact-document-studio|artifact-genoffice-editor|artifact-slides-editor|artifact-vvveb-editor|hardware-blueprint-artifact|parametric-cad-artifact|model-viewer|vimax-film-artifact|vox-production-artifact|socials-manager-post-artifact|inline-gadget|markdown-artifact-editor|chat-markdown)$/ },
        args => ({ path: args.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ loader: "tsx", resolveDir: root,
        contents: args.path === "dynamic" ? `import {lazy, Suspense} from "react";
          export default function dynamic(load) {
            const C = lazy(load);
            return p => <Suspense fallback={null}><C {...p}/></Suspense>
          }` : 'export default function Editor({stored}) { return <article>{stored?.content ?? "Unexpected editor"}</article>; }',
      }));
    }}],
  });
  const files = new Map(bundle.outputFiles.map(f => [path.basename(f.path), f.contents]));
  const parsers = new Map(Object.entries(bundle.metafile.outputs).flatMap(([file, info]) =>
    Object.keys(info.inputs).filter(k => /\/(?:schemas|post-artifact)\.ts$/.test(k))
      .map(k => [path.basename(file), k.split("/").at(-2)])));
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(existsSync);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [], loaded = [], reads = [];
  page.on("pageerror", error => errors.push(error.message));
  const moduleStarted = Promise.withResolvers(), release = Promise.withResolvers();
  const bodyStarted = Promise.withResolvers();
  await page.route("**/*", async route => {
    const url = new URL(route.request().url()), name = path.basename(url.pathname);
    if (files.has(name)) {
      if (parsers.has(name)) {
        const format = parsers.get(name);
        loaded.push(format);
        if (format === "hardware") { moduleStarted.resolve(); await release.promise; }
      }
      return route.fulfill({ contentType: "text/javascript", body: Buffer.from(files.get(name)) });
    }
    if (url.pathname === "/api/hermes/artifacts/fixture/preview") {
      const version = Number(url.searchParams.get("version"));
      reads.push(version);
      if (version === 2) { bodyStarted.resolve(); await moduleStarted.promise; }
      if (version === 5 && reads.filter(v => v === 5).length === 1) return route.fulfill({ status: 503, body: "" });
      if (version === 5) return route.fulfill({ json: {
        schemaVersion: 1, providerId: "local", providerName: "Local", content: "Validated post",
      } });
      return route.fulfill({ body: ["", "First text", "{}", "New text", "invalid"][version] });
    }
    if (url.pathname !== "/") return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><main></main><script type="module" src="/stdin.js"></script>' });
  });
  await page.goto("http://fixture.test/");
  await page.getByText("First text", { exact: true }).waitFor();
  assert.deepEqual(loaded, []);
  await page.evaluate(() => window.show("hardware-blueprint", 2));
  await Promise.all([bodyStarted.promise, moduleStarted.promise]);
  // With the module still held, abort after the response body has finished.
  const cancelled = await page.evaluate(async () => {
    const controller = new AbortController();
    const original = window.fetch;
    const read = Promise.withResolvers();
    window.fetch = async () => ({ ok: true, text: async () => {
      read.resolve();
      return "large text".repeat(100_000);
    } });
    try {
      const request = window.readPreview("/cancelled", "hardware-blueprint", controller.signal);
      await read.promise;
      await new Promise(resolve => setTimeout(resolve, 0));
      controller.abort();
      return await Promise.race([
        request.then(() => "resolved", error => error.name),
        new Promise(resolve => setTimeout(() => resolve("stalled"), 1500)),
      ]);
    } finally { window.fetch = original; }
  });
  assert.equal(cancelled, "AbortError");
  await page.evaluate(() => window.show("text", 3));
  await page.getByText("New text", { exact: true }).waitFor();
  release.resolve();
  await page.evaluate(() => window.show("parametric-cad", 4));
  await page.getByText("This CAD design's stored data could not be read.", { exact: true }).waitFor();
  assert.equal(await page.locator("article").count(), 0);
  await page.evaluate(() => window.show("socials-manager-post", 5));
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByText("Validated post", { exact: true }).waitFor();
  assert.deepEqual(loaded, ["hardware", "cad", "socials-manager"]);
  assert.deepEqual(reads, [1, 2, 3, 4, 5, 5]);
  assert.deepEqual(errors, []);
});
