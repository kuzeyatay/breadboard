import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

const root = path.resolve(import.meta.dirname, "..");

test("the text stays visible, the view has a placeholder, and actions wait for a usable control", { timeout: 60_000 }, async t => {
  const bundle = await build({
    bundle: true, write: false, outdir: "out", platform: "browser", format: "iife", jsx: "automatic",
    alias: { "@": path.join(root, "src") }, logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".woff2": "empty", ".woff": "empty", ".ttf": "empty", ".png": "dataurl", ".svg": "dataurl" },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { useState } from "react";
      import { InteractiveAnswerContent, useTurnCompanion } from "./src/app/components/hermes/interactive-answer-watcher";
      import OpenUiAnswer from "./src/app/components/hermes/openui-answer";
      const saved = new Date().toISOString();
      const resource = { id: "openui:test", title: "Area", data: {
        program: 'root = Col([size, area])\\n$x = 4\\nsize = Slider($x, 1, 10, 1, "Width")\\narea = Text("Area " + $x * $x)'
      }};
      let phase = "waiting";
      window.fetch = async () => Response.json(phase === "ready" ? { status: phase, kind: "view", resource }
        : phase === "generating" ? { status: phase, kind: "view" } : { status: phase });
      function App() {
        const [mode, show] = useState("live");
        window.phase = next => { phase = next; if (next === "saved" || next === "none") show(next); };
        const turn = useTurnCompanion({ conversationPublicId: "chat", turnRunning: false,
          newestAssistant: { clientMessageId: mode, responseCompletedAt: saved } });
        if (mode === "saved") return <OpenUiAnswer resource={resource} />;
        return <><p>The square has area 16.</p>
          <InteractiveAnswerContent snapshot={turn.snapshot} clientMessageId={mode} existingResourceIds={[]}
            answerDone={turn.answerDone} onMounted={turn.onMounted} />
          {turn.building ? <span data-working>{turn.activity?.label}</span> : <button>Copy answer</button>}</>;
      }
      createRoot(document.getElementById("root")).render(<App />);
    ` },
  });
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 720 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent('<html data-theme="light"><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
  const block = page.locator("[data-companion-placeholder]");
  async function expectViewPlaceholder() {
    await expect(block).toHaveAccessibleName("Loading interactive view");
    await expect(block).toHaveText("");
    await expect(block.locator("svg")).toHaveCount(0);
  }
  const copy = page.getByText("Copy answer");
  await expect(page.locator("[data-working]")).toHaveText("Thinking");
  await expect(block).toHaveCount(0);
  await page.evaluate(() => window.phase("generating"));
  await expectViewPlaceholder();
  await expect(page.getByText("The square has area 16.")).toBeVisible();
  await expect(copy).toHaveCount(0);
  await page.evaluate(() => {
    window.early = false;
    new MutationObserver(() => {
      if (document.body.innerText.includes("Copy answer") && !document.querySelector('input[type="range"]')) window.early = true;
    }).observe(document.body, { childList: true, subtree: true });
    window.phase("ready");
  });
  await expect(copy).toBeVisible();
  await expect(block).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.early), false);
  await page.getByRole("slider").press("ArrowRight");
  await expect(page.getByText("Area 25")).toBeVisible();
  await page.evaluate(() => window.phase("none"));
  await expect(copy).toBeVisible();
  await expect(block).toHaveCount(0);
  await expect(page.getByRole("slider")).toHaveCount(0);
  await page.evaluate(() => {
    window.requestIdleCallback = run => { window.mountCard = run; return 1; };
    window.phase("saved");
  });
  await expectViewPlaceholder();
  await page.waitForFunction(() => !!window.mountCard);
  await page.evaluate(() => window.mountCard());
  await expect(page.getByRole("slider")).toBeVisible();
  await expect(block).toHaveCount(0);
  assert.deepEqual(errors, []);
});
