import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

const dashboard = path.resolve(import.meta.dirname, "..");
const stubs = {
  "next/navigation": "export const useRouter = () => ({ push: href => history.pushState(null, '', href) }); export const useSearchParams = () => new URLSearchParams(location.search);",
  "@/app/components/spotify-ambient-background": "export default () => null;",
  "@/app/components/spotify-ambient-context": "export const SpotifyAmbientProvider = props => props.children;",
  "@/app/components/use-page-appearance": "export const usePageAppearance = () => ({theme: 'light'});",
  "@/app/workflows/components/workflow-proposals": "export const WorkflowProposals = () => null;",
  "@/app/workflows/teach/teach-client": "export const loadTeachAvailability = async () => ({available:true});",
};
const bundle = await build({
  stdin: { resolveDir: dashboard, loader: "tsx", contents: `
    import {createRoot} from "react-dom/client";
    import SpacesHome from "./src/app/spaces/spaces-home";
    createRoot(document.querySelector("#app")).render(<SpacesHome ownerKey="test" />);` },
  outfile: "ui.js", write: false, bundle: true, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "private-launcher", setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path }) => path in stubs ? { path, namespace: "fixture" } : undefined);
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({ contents: stubs[path] }));
  } }],
});

test("the Image dialog retries in place and opens the generated file in the correct viewer", async t => {
  const executablePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, chromium.executablePath(),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(value => value && fs.existsSync(value));
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const workspaces = [{ name: "Studio", slug: "studio" }];
  const records = [];
  const calls = [];
  let shouldFail = true;
  await page.route("http://spaces.test/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/spaces") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="app"></div>' });
    if (url.pathname === "/api/office/files") {
      if (route.request().method() === "GET") return route.fulfill({ json: { files: records, workspaces } });
      assert.equal(route.request().postDataJSON().gardenId, "root-2");
      return route.fulfill({ json: { file: { id: "document", gardenId: "root-2", name: "Notes.docx" } } });
    }
    if (url.pathname === "/api/gardens/root-2/files") {
      assert.equal(decodeURIComponent(route.request().headers()["x-file-path"]), "Spaces/Imported.md");
      return route.fulfill({ json: { file: { id: "imported", gardenId: "root-2", name: "Imported.md" } } });
    }
    if (url.pathname === "/api/clusters") {
      workspaces.push({ name: "Root", slug: "root-2" });
      return route.fulfill({ json: { slug: "root-2" } });
    }
    if (url.pathname === "/api/spaces/images") {
      const body = route.request().postDataJSON();
      calls.push(body);
      if (shouldFail) { shouldFail = false; return route.fulfill({ status: 503, json: { error: "Generator is starting" } }); }
      const file = { id: "image-" + calls.length, gardenId: body.gardenId, path: "Spaces/Poster.png", name: "Poster.png",
        updatedAt: new Date().toISOString(), tab: "designs", gardenName: workspaces.find(g => g.slug === body.gardenId).name };
      records.push(file);
      return route.fulfill({ json: { file } });
    }
    return route.fulfill({ json: { workflows: [] } });
  });
  const launch = async () => {
    await page.goto("http://spaces.test/spaces");
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css")).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
    await expect(page.getByRole("button", { name: /Image Generate from a prompt/ })).toBeEnabled();
  };
  await launch();
  const destination = page.getByLabel("New files go to");
  await destination.selectOption("");
  const tile = page.getByRole("button", { name: /Image Generate from a prompt/ });
  await tile.click();
  const dialog = page.getByRole("dialog", { name: "Generate an image" });
  await expect(dialog.getByRole("button", { name: "Generate image" })).toBeDisabled();
  await dialog.getByLabel("Prompt").fill("A green glass vase");
  await dialog.getByLabel("Generator").selectOption("comfyui");
  await dialog.getByRole("button", { name: "Generate image" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Generator is starting");
  await expect(dialog.getByLabel("Prompt")).toHaveValue("A green glass vase");
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(page).toHaveURL("http://spaces.test/spaces/edit?garden=root-2&file=image-2");
  assert.equal(workspaces.length, 2);
  assert.deepEqual(calls.map(call => call.generator), ["comfyui", "comfyui"]);
  await launch();
  await destination.selectOption("studio");
  await page.getByRole("cell", { name: "Poster.png", exact: true }).click();
  await expect(page).toHaveURL("http://spaces.test/spaces/edit?garden=root-2&file=image-2");
  await launch();
  await tile.click();
  await dialog.getByLabel("Prompt").fill("An ink drawing");
  await dialog.getByRole("button", { name: "Generate image" }).click();
  await expect(page).toHaveURL("http://spaces.test/garden/studio?file=image-3&fileGarden=studio");
  assert.equal(calls.at(-1).generator, "basic");

  await launch();
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = (url, init) => {
      if (url !== "/api/spaces/images") return fetch(url, init);
      window.pendingImages = (window.pendingImages ?? 0) + 1;
      window.renderSignal = init.signal;
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    };
  });
  await tile.click();
  await dialog.getByLabel("Prompt").fill("A drawing to cancel");
  await dialog.locator("form").evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
  await expect(dialog.getByRole("button", { name: "Generating…" })).toBeDisabled();
  assert.equal(await page.evaluate(() => window.pendingImages), 1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.renderSignal.aborted), true);
  await expect(page).toHaveURL("http://spaces.test/spaces");
  await destination.selectOption("");
  await page.getByRole("button", { name: "Docs .docx" }).click();
  await page.getByRole("button", { name: "Create blank" }).click();
  await expect(page).toHaveURL("http://spaces.test/spaces/edit?garden=root-2&file=document");
  await launch();
  await page.locator('input[type="file"]').setInputFiles({ name: "Imported.md", mimeType: "text/markdown", buffer: Buffer.from("# Notes") });
  await expect(page).toHaveURL("http://spaces.test/spaces/edit?garden=root-2&file=imported");

  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new DOMException("Storage is disabled", "SecurityError"); } });
  });
  await launch();
  await expect(destination).toHaveValue("studio");
  await destination.selectOption("");
  // Wait for a newly returned workspace to appear, proving the refresh reached React.
  workspaces.push({ name: "Field Notes", slug: "field-notes" });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(destination.locator('option[value="field-notes"]')).toHaveCount(1);
  await expect(destination).toHaveValue("");
  await page.getByRole("button", { name: "Docs .docx" }).click();
  await page.getByRole("button", { name: "Create blank" }).click();
  await expect(page).toHaveURL("http://spaces.test/spaces/edit?garden=root-2&file=document");
});
