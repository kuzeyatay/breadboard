import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";

const root = path.resolve(import.meta.dirname, "..");

test("Terminal and Garden chat rows disclose fresh, chat-specific memory without opening the chat", { timeout: 90_000 }, async (t) => {
  const { outputFiles } = await build({
    absWorkingDir: root, bundle: true, write: false, platform: "browser", jsx: "automatic",
    alias: { "@": path.join(root, "src") },
    plugins: [{ name: "rail-icon", setup(build) {
      build.onResolve({ filter: /^\.\/artifact-panel$/ }, () => ({ path: "icon", namespace: "fixture" }));
      build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const ArtifactArchiveIcon = () => null;" }));
    } }],
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import {createRoot} from "react-dom/client";
      import TerminalSidebar from "./src/app/components/hermes/terminal-sidebar";
      const garden = location.pathname === "/garden";
      const ids = garden ? ["42", "conv_linked"] : ["conv_terminal", "conv_second"];
      const chats = ids.map((id, i) => ({
        id, href: location.pathname + "?chat=" + id,
        memoryConversationId: id === "42" ? "conv_workspace" : id,
        title: i ? "Other chat" : "Match DM message button to channels",
        updatedAt: new Date(Date.now() - (i ? 4320 : 18) * 60000).toISOString().slice(0, 19).replace("T", " "),
        active: false, pinned: !i, highlight: null, unread: false,
      }));
      const root = createRoot(document.querySelector("main"));
      window.showBotRows = (rows = []) => root.render(<TerminalSidebar
        surface={garden ? "tinted" : "paper"} showBots={!garden} chats={[...chats, ...rows]} loading={false} collapsed={false}
        onOpenChat={chat => document.querySelector("output").textContent = chat.id} />);
      window.showBotRows();
    ` },
  });
  const stylesheet = path.join(root, "src/app/globals.css");
  const { css } = await postcss([tailwindcss({ base: root })]).process(fs.readFileSync(stylesheet, "utf8"), { from: stylesheet });
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());

  for (const garden of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const id = garden ? "conv_workspace" : "conv_terminal";
    let memory = "Use the same message action in channels and direct chats.";
    const reads = [];
    await page.route("https://chat-preview.test/**", route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith("/api/agent-memory/conversations/")) {
        const key = pathname.split("/").pop();
        reads.push(key);
        return route.fulfill({ json: { memory: key === id ? memory : "" } });
      }
      return route.fulfill({ contentType: "text/html", body: '<html data-theme="dark"><main style="display:flex;height:100vh"></main><output></output></html>' });
    });
    await page.goto(`https://chat-preview.test/${garden ? "garden" : "terminal"}`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: outputFiles[0].text });
    const first = page.getByRole("button", { name: "Match DM message button to channels", exact: true });
    const other = page.getByRole("button", { name: "Other chat", exact: true });
    const card = page.getByRole("tooltip");
    await expect(first).toBeVisible();
    assert.deepEqual(reads, []);
    await first.hover();
    await expect(card).toContainText(memory);
    await expect(card).toContainText("18m ago");
    const rowBox = await first.locator("..").boundingBox();
    assert.ok((await card.boundingBox()).x >= rowBox.x + rowBox.width);
    await expect(page.locator("output")).toBeEmpty();
    if (process.env.BREADBOARD_CHAT_HOVER_SCREENSHOTS) {
      await page.screenshot({ path: path.join(process.env.BREADBOARD_CHAT_HOVER_SCREENSHOTS, garden ? "garden.png" : "terminal.png") });
    }
    await card.hover();
    await expect(card).toContainText(memory);
    await page.mouse.move(950, 10);
    await expect(card).toHaveCount(0);
    await first.hover();
    await expect(card).toContainText(memory);
    await other.hover();
    await expect(card).toContainText("No saved memory yet.");
    await expect(card).toContainText("3d ago");
    assert.deepEqual(reads, [id, id, garden ? "conv_linked" : "conv_second"]);
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    memory = "The saved memory was updated.";
    await page.setViewportSize({ width: 390, height: 700 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await first.focus();
    await expect(card).toContainText(memory);
    await expect(first).toBeFocused();
    const narrow = await card.boundingBox();
    assert.ok(narrow.x >= 0 && narrow.x + narrow.width <= 390 && narrow.width > 200);
    await first.press("Enter");
    await expect(page.locator("output")).toHaveText(garden ? "42" : "conv_terminal");
    await expect(card).toHaveCount(0);
    await page.setViewportSize({ width: 1000, height: 800 });
    await first.hover();
    await page.getByRole("button", { name: "More actions for Match DM message button to channels" }).click();
    await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);
    await page.keyboard.press("Escape");
    if (!garden) {
      const rows = ["Bread", "Sage", "Nova"].map((title, i) => ({
        title, id: "conv_bot" + i, titlePrefix: i ? "Bot" : "Primary", defaultBotId: title.toLowerCase(), defaultBotContacted: false,
        updatedAt: new Date().toISOString(), active: false, pinned: false, highlight: null, unread: false,
      }));
      await page.evaluate(rows => window.showBotRows(rows), rows);
      await expect(page.getByRole("button", { name: "Bread", exact: true })).toHaveCount(0);
      rows[0].defaultBotContacted = rows[1].defaultBotContacted = true;
      await page.evaluate(rows => window.showBotRows(rows), rows);
      const toggle = page.getByRole("button", { name: "Bots 2", exact: true });
      const group = toggle.locator("xpath=ancestor::section[1]");
      await expect(group.getByRole("listitem")).toHaveCount(2);
      await expect(group.getByRole("button", { name: "Sage", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Nova", exact: true })).toHaveCount(0);
      await toggle.click();
      await expect(group.getByRole("listitem")).toHaveCount(0);
      await toggle.click();
      await group.getByRole("button", { name: "Bread", exact: true }).click();
      await expect(page.locator("output")).toHaveText("conv_bot0");
      await page.evaluate(() => { window.showBotRows(); document.querySelector("output").textContent = ""; });
      await expect(toggle).toHaveCount(0);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
});
