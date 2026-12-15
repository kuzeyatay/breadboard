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
  "../stores/workflow-store": `import { create } from "zustand";
    export const useWorkflowStore = create(() => ({ name: "Poster" }));
    window.renameWorkflow = name => useWorkflowStore.setState({name});`,
};
const bundle = await build({
  stdin: { resolveDir: dashboard, loader: "tsx", contents: `
    import {createRoot} from "react-dom/client";
    import SpacesHome from "./src/app/spaces/spaces-home";
    import {RunDrawer} from "./src/app/workflows/components/run-drawer";
    import {useRunStore} from "./src/app/workflows/stores/run-store";
    const root = createRoot(document.querySelector("#app"));
    if (location.pathname === "/workflows") {
      useRunStore.getState().start();
      useRunStore.getState().finish({ status: "success", runId: "run", output: "Result" });
      root.render(<RunDrawer workflowId="workflow" />);
    } else root.render(<SpacesHome ownerKey="test" />);` },
  outfile: "ui.js", write: false, bundle: true, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "private-launcher", setup(builder) {
    builder.onResolve({ filter: /^(next\/|@\/app\/|\.\.\/stores\/)/ }, ({ path }) => path in stubs ? { path, namespace: "fixture" } : undefined);
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({ contents: stubs[path], resolveDir: dashboard }));
  } }],
});

let browser;
test.before(async () => {
  const executablePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, chromium.executablePath(),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(value => value && fs.existsSync(value));
  browser = await chromium.launch({ executablePath, headless: true });
});
test.after(() => browser?.close());

async function browserPage(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  return page;
}

async function render(page, path = "/spaces") {
  await page.goto("http://spaces.test" + path);
  await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
}

test("the Image dialog retries in place and opens the generated file in the correct viewer", async t => {
  const page = await browserPage(t);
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
    await render(page);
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

test("cancelling while preparing the first image leaves Spaces usable and never submits a render", async t => {
  const page = await browserPage(t);
  await page.route("http://spaces.test/**", route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/spaces") return route.fulfill({ contentType: "text/html", body: '<div id="app"></div>' });
    return route.fulfill({ json: { files: [], workspaces: [], workflows: [] } });
  });
  await render(page);
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.renders = 0;
    window.fetch = (url, init) => {
      if (url === "/api/spaces/images") window.renders++;
      if (url !== "/api/clusters") return fetch(url, init);
      window.pendingRoot = true;
      window.rootSignal = init.signal;
      return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    };
  });
  const image = page.getByRole("button", { name: /Image Generate from a prompt/ });
  await image.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Prompt").fill("A still life");
  await dialog.getByRole("button", { name: "Generate image" }).click();
  await page.waitForFunction(() => window.pendingRoot);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await page.evaluate(() => window.rootSignal?.aborted), true);
  await expect(image).toBeEnabled();
  assert.equal(await page.evaluate(() => window.renders), 0);
});

test("a broken workflow response keeps Spaces usable and a retry displays the restored list", async t => {
  const page = await browserPage(t);
  let attempts = 0;
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("http://spaces.test/**", route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/spaces") return route.fulfill({ contentType: "text/html", body: '<div id="app"></div>' });
    if (pathname === "/api/workflows/local") {
      return route.fulfill({ json: { workflows: ++attempts === 1 ? {} : [{ id: "flow", name: "My workflow" }] } });
    }
    return route.fulfill({ json: { files: [], workspaces: [] } });
  });
  await render(page);
  await expect(page.getByRole("alert")).toContainText("workflows");
  await expect(page.getByRole("button", { name: /Image Generate from a prompt/ })).toBeEnabled();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("cell", { name: "My workflow", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  assert.deepEqual(errors, []);
});

test("workflow saves wait for a valid destination list and keep the original selection throughout a save", async t => {
  const page = await browserPage(t);
  const saves = [];
  let attempts = 0;
  const pending = Promise.withResolvers();
  t.after(() => pending.resolve());
  await page.route("http://spaces.test/**", async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/workflows") return route.fulfill({ contentType: "text/html", body: '<div id="app"></div>' });
    if (pathname === "/api/clusters" && request.method() === "GET") {
      if (++attempts === 1) return route.fulfill({ status: 503, json: { error: "Try again" } });
      return route.fulfill({ json: { clusters: [{ name: "Studio", slug: "studio" }, { name: "Root", slug: "root-2" }] } });
    }
    if (pathname === "/api/workflows/workflow/save-output") {
      const body = request.postDataJSON();
      saves.push(body);
      await pending.promise;
      return route.fulfill({ json: { file: { id: "file", name: "Poster.md", gardenId: body.gardenId } } });
    }
    return route.abort();
  });
  await page.addInitScript(() => localStorage.setItem("breadboard:office:workspace", "none"));
  await render(page, "/workflows");
  const save = page.getByRole("button", { name: "Save", exact: true });
  const workspace = page.getByLabel("Workspace", { exact: true });
  await expect(page.getByRole("alert")).toContainText("workspaces");
  await expect(save).toBeDisabled();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(workspace).toBeEnabled();
  await expect(workspace).toHaveValue("");
  await save.click();
  await expect.poll(() => saves.length).toBe(1);
  await page.evaluate(() => window.renameWorkflow("Renamed"));
  await expect(workspace).toBeDisabled();
  await expect(page.getByRole("button", { name: "Saving." })).toBeDisabled();
  pending.resolve();
  const open = page.getByRole("link", { name: "Open it" });
  await expect(open).toHaveAttribute("href", "/spaces/edit?garden=root-2&file=file");
  await page.getByRole("button", { name: "Save again" }).click();
  await workspace.selectOption("studio");
  await save.click();
  await expect(open).toHaveAttribute("href", "/garden/studio?file=file&fileGarden=studio");
  assert.deepEqual(saves.map(save => save.gardenId), ["root-2", "studio"]);
});
