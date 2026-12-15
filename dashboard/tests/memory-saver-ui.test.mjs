import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import esbuild from "esbuild";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";
import { _electron as electron } from "playwright";
import { expect } from "@playwright/test";

const root = path.resolve(import.meta.dirname, "..");
const desktop = path.resolve(root, "../desktop");
const desktopRequire = createRequire(path.join(desktop, "package.json"));

test("Memory Saver saves, reverses pending changes and applies on the next Electron launch", { timeout: 60000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bb-memory-saver-ui-"));
  const profile = path.join(scratch, "profile");
  fs.mkdirSync(profile);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  let app;
  try {
    await esbuild.build({
      absWorkingDir: root,
      stdin: { resolveDir: root, loader: "tsx", contents: `
        import React from "react";
        import {createRoot} from "react-dom/client";
        import Panel from "./src/app/profile/memory-saver-panel";
        createRoot(document.querySelector("main")).render(<React.StrictMode><Panel/></React.StrictMode>);
      ` }, bundle: true, outfile: path.join(scratch, "panel.js"), platform: "browser",
    });
    const input = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8")
      .replace('@source "../**/*.{js,mjs,cjs,ts,tsx,jsx,mdx}";', '@source "./profile/memory-saver-panel.tsx";');
    const { css } = await postcss([tailwindcss({ base: root })]).process(input, { from: path.join(root, "src/app/globals.css") });
    fs.writeFileSync(path.join(scratch, "panel.css"), css);
    fs.writeFileSync(path.join(scratch, "index.html"), `<!doctype html><html data-theme="light">
      <link rel="stylesheet" href="panel.css"><body style="padding:18px"><main></main><script src="panel.js"></script></body></html>`);
    await esbuild.build({
      absWorkingDir: desktop, entryPoints: { saver: "src/main/memory-saver.ts", preload: "src/preload/preload.ts" },
      bundle: true, platform: "node", external: ["electron"], outdir: scratch,
    });
    const main = path.join(scratch, "main.cjs");
    fs.writeFileSync(main, `
      const {app, BrowserWindow, ipcMain} = require("electron");
      const {MemorySaver, registerMemorySaverHandlers} = require("./saver.js");
      const path = require("node:path");
      app.setPath("userData", path.join(__dirname, "profile"));
      const saver = new MemorySaver(app.getPath("userData"), process.argv.slice(1));
      global.nextArgs = () => saver.launchArgs();
      app.whenReady().then(async () => {
        const win = new BrowserWindow({width: 580, height: 245, show: false, webPreferences: {
          sandbox: true, contextIsolation: true, preload: path.join(__dirname, "preload.js"),
        }});
        registerMemorySaverHandlers(ipcMain, saver, e => e.sender === win.webContents && e.senderFrame === e.sender.mainFrame);
        await win.loadFile(path.join(__dirname, "index.html"));
      });
    `);
    const { MemorySaver } = desktopRequire(path.join(scratch, "saver.js"));
    let args = new MemorySaver(profile, [main]).launchArgs();
    for (const [step, enabled] of [true, false, true].entries()) {
      app = await electron.launch({ executablePath: desktopRequire("electron"), args, cwd: scratch, env });
      const page = await app.firstWindow();
      const toggle = page.getByRole("switch", { name: "Memory Saver" });
      const pending = page.getByRole("status");
      await expect(toggle).toHaveAttribute("aria-checked", String(enabled));
      await expect(pending).toBeEmpty();
      assert.equal(await app.evaluate(({ app }) => app.commandLine.getSwitchValue("renderer-process-limit")), enabled ? "6" : "");
      if (step === 2) break;
      await toggle.press("Space");
      await expect(toggle).toHaveAttribute("aria-checked", String(!enabled));
      await expect(pending).toContainText(enabled ? "turn Memory Saver off" : "turn Memory Saver on");
      await page.reload();
      await expect(toggle).toHaveAttribute("aria-checked", String(!enabled));
      await toggle.click();
      await expect(pending).toBeEmpty();
      await expect(toggle).toHaveAttribute("aria-checked", String(enabled));
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", String(!enabled));
      await page.setViewportSize({ width: 360, height: 320 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      if (process.env.BREADBOARD_MEMORY_SAVER_SCREENSHOT && !enabled) {
        await page.screenshot({ path: process.env.BREADBOARD_MEMORY_SAVER_SCREENSHOT });
      }
      const next = await app.evaluate(() => global.nextArgs());
      const entry = next.indexOf(main);
      assert(entry >= 0);
      args = next.slice(entry);
      await app.close();
      app = undefined;
    }
  } finally {
    await app?.close();
    assert.equal(path.dirname(path.resolve(scratch)), path.resolve(os.tmpdir()));
    assert(path.basename(scratch).startsWith("bb-memory-saver-ui-"));
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
