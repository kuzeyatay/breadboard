import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import tailwindcss from "@tailwindcss/postcss";
import { build } from "esbuild";
import postcss from "postcss";

test("the upload warning explains the affected document on hover and keyboard focus", async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const workspace = fs.readFileSync(path.join(root, "src/app/gardens/[clusterSlug]/workspace-client.tsx"), "utf8");
  const rows = workspace.slice(workspace.indexOf("function renderMarkdownRows"), workspace.indexOf("type FolderTreeNode"));
  const bundle = await build({
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    alias: { "@": path.join(root, "src") },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { DocumentUploadWarning } from "./src/app/components/document-upload-warning";
      import DocumentContextMenu from "./src/app/components/document-context-menu";
      import OverflowMarquee from "./src/app/components/overflow-marquee";
      import { gardenSourceDisplay, isPptxSource } from "./src/lib/garden-source-display";
      import { gardenDocumentHref } from "./src/lib/garden-document-route";
      import { documentUploadTimeTitle, formatDocumentUploadTime } from "./src/lib/document-upload-time";
      const Link = "a", documentsReveal = null, selectedDocumentSlugs = [], clusterSlug = "course";
      const savingFlagSlug = null, openFlagPaletteSlug = null, deletingDocumentSlug = null;
      ${rows}
      const docs = ["OCR was skipped.", "Visual figure extraction was skipped.", undefined]
        .map((extractionWarning, i) => ({
          type: "source-document", sourceType: "pdf", sourceFile: "Lecture " + i + ".pdf",
          slug: "lecture-" + i, sourcePdf: "lecture.pdf", title: "", description: "",
          date: new Date(Date.now() - 3 * 3600000).toISOString(), extractionWarning,
        }));
      createRoot(document.querySelector("main")).render(renderMarkdownRows(docs));
    ` },
  });
  const from = path.join(root, "src/app/globals.css");
  const { css } = await postcss([tailwindcss({ base: root })]).process(fs.readFileSync(from, "utf8"), { from });
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 245 } });
  await page.setContent('<main style="width: 258px; overflow: auto"></main>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const markers = page.getByRole("button", { name: "Upload warning" });
  const tooltip = page.getByRole("tooltip");
  await expect(markers).toHaveCount(2);
  await expect(markers.first()).toHaveText("!");
  const date = page.getByText("Uploaded 3h ago", { exact: true }).first();
  await expect(date).toHaveAttribute("title", /^Uploaded /);
  const timeBox = await date.boundingBox();
  const markerBox = await markers.first().boundingBox();
  assert.ok(markerBox.x >= timeBox.x + timeBox.width && markerBox.y < timeBox.y + timeBox.height);
  await markers.first().hover();
  await expect(tooltip).toHaveText("OCR was skipped.");
  await page.mouse.move(300, 225, { steps: 10 });
  await expect(tooltip).toHaveCount(0);
  await page.evaluate(() => document.documentElement.dataset.theme = "dark");
  await markers.last().focus();
  await expect(tooltip).toHaveText("Visual figure extraction was skipped.");
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
});
