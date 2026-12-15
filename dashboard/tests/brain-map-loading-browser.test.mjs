import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

const root = path.resolve(import.meta.dirname, "..");
const garden = { id: "garden:a", kind: "garden", gardenSlug: "a", label: "Fixture", origins: [] };
const pages = ["First", "Second"].map(label => ({
  id: label, label, kind: "page", gardenSlug: "a", href: "/garden/a?note=" + label, origins: [],
}));
const graph = {
  revision: "ready", layoutKey: "fixture", scope: { kind: "all" }, warnings: [],
  scopeOptions: [{ id: "all", kind: "all", label: "Knowledge" }], nodes: [garden, ...pages],
  edges: [{ id: "link", source: "First", target: "Second", relation: "related_to", confidence: 0.9 }],
};

test("Knowledge loads its renderer during an outage and recovers with an interactive map", { timeout: 90_000 }, async t => {
  const bundle = await build({
    absWorkingDir: root, write: false, bundle: true, splitting: true, format: "esm",
    outdir: "fixture", jsx: "automatic", tsconfig: "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import {createRoot} from "react-dom/client";
      import BrainMapPanel from "./src/app/profile/brain-map-panel";
      createRoot(document.querySelector("main")).render(<BrainMapPanel initialScope="all" userId={1}/>);
    ` },
    plugins: [{ name: "fixture-shell", setup(builder) {
      builder.onResolve({ filter: /^(next\/navigation|\.\.\/garden\/garden-assistant)$/ }, args => ({ path: args.path, namespace: "fixture-shell" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture-shell" }, args => ({
        contents: args.path === "next/navigation" ? "export const useRouter = () => ({push() {}});" :
          "export default function Assistant({onPanelWidthChange}) { window.resizeDrawer = onPanelWidthChange; return null; }",
      }));
    } }],
  });
  const files = new Map(bundle.outputFiles.map(file => [path.basename(file.path), file.contents]));
  assert.ok(files.has("stdin.css"), "the panel includes the map stylesheet before the canvas loads");
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let online = false;
  let revoked = false;
  let attempts = 0;
  let loadedCanvasChunk = false;
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/profile/brain-graph") {
      attempts++;
      if (revoked) return route.fulfill({ status: 403, json: { error: "Access revoked." } });
      return online ? route.fulfill({ json: graph }) : route.fulfill({ status: 503, body: "" });
    }
    const name = path.basename(url.pathname);
    if (files.has(name)) {
      if (name.startsWith("brain-map-canvas-")) loadedCanvasChunk = true;
      return route.fulfill({ contentType: name.endsWith(".css") ? "text/css" : "text/javascript", body: Buffer.from(files.get(name)) });
    }
    if (url.pathname !== "/knowledge") return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ contentType: "text/html", body: '<html data-theme="dark"><link rel="stylesheet" href="/stdin.css"><main></main><style>.graph-container{width:800px;height:450px}</style><script type="module" src="/stdin.js"></script></html>' });
  });
  await page.goto("http://fixture.test/knowledge");
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible({ timeout: 15_000 });
  assert.equal(attempts, 3);
  assert.equal(loadedCanvasChunk, true);
  assert.equal(await page.evaluate(async () => {
    const sizes = await Promise.all(["400", "700"].map(weight => document.fonts.load(weight + ' 16px "Alte Haas Map"')));
    return sizes.every(matches => matches.some(font => font.status === "loaded"));
  }), true);
  online = true;
  await retry.click();
  await expect(page.locator(".graph-container canvas").first()).toBeVisible({ timeout: 25_000 });
  assert.equal(await page.locator(".knowledge-map-explore").evaluate(element =>
    getComputedStyle(element).getPropertyValue("--topology-topic-0").trim().toLowerCase()), "#ff5a5f");
  await page.evaluate(() => window.resizeDrawer(360));
  await expect(page.locator(".knowledge-assistant-workspace")).toHaveCSS("--knowledge-drawer-width", "360px");
  await page.evaluate(() => window.resizeDrawer(0));
  await expect(page.locator(".knowledge-assistant-workspace")).toHaveCSS("--knowledge-drawer-width", "0px");
  await expect(page.locator("#knowledge-pages option")).toHaveCount(0);
  await page.getByText("Topics and paths", { exact: true }).click();
  await expect(page.locator("#knowledge-pages option")).toHaveCount(2);
  await page.getByLabel("Path from page").fill("First (Fixture)");
  await page.getByLabel("Path to page").fill("Second (Fixture)");
  await page.getByRole("button", { name: "Find path", exact: true }).click();
  await expect(page.getByRole("list", { name: "Path", exact: true }).getByRole("listitem")).toHaveCount(2);
  await page.getByText("Browse all 2 pages as a list").click();
  await expect(page.getByRole("link", { name: "First", exact: true }).last()).toBeVisible();
  revoked = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("Access revoked.")).toBeVisible();
  await expect(page.locator(".graph-container")).toHaveCount(0);
  assert.deepEqual(errors, []);
});
