import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";

const root = path.resolve(import.meta.dirname, "..");

// A rail with a thousand chats draws only the rows near the visible part of
// Recents. Everything the reader can see must stay as it was: the scrollbar,
// the rows at any scroll position, and no frame that shows an undrawn list.
test("a long Recents list is drawn progressively without changing what the rail shows", { timeout: 120_000 }, async (t) => {
  const { outputFiles } = await build({
    absWorkingDir: root, bundle: true, write: false, platform: "browser", jsx: "automatic",
    alias: { "@": path.join(root, "src") },
    plugins: [{ name: "rail-icon", setup(build) {
      build.onResolve({ filter: /^\.\/artifact-panel$/ }, () => ({ path: "icon", namespace: "fixture" }));
      build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const ArtifactArchiveIcon = () => null;" }));
    } }],
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import {createRoot} from "react-dom/client";
      import {flushSync} from "react-dom";
      import TerminalSidebar from "./src/app/components/hermes/terminal-sidebar";
      const chats = Array.from({ length: 1127 }, (_, i) => ({
        id: "conv_" + i, href: "/terminal?chat=" + i, memoryConversationId: "conv_" + i,
        title: i % 7 === 0 ? "A much longer chat title that will not fit inside the rail " + i : "Chat number " + i,
        updatedAt: "2026-12-18 08:00:00", active: false, pinned: i < 4, highlight: null, unread: false,
      }));
      const noop = () => {};
      window.renderRail = (activeChatId) => flushSync(() => createRoot(document.querySelector("main")).render(
        <TerminalSidebar surface="paper" chats={chats} loading={false} collapsed={false} activeChatId={activeChatId}
          openPanel={null} onTogglePanel={noop} onNewChat={noop} onOpenSearch={noop} onOpenChat={noop}
          onRenameChat={noop} onTogglePin={noop} onArchiveChat={noop} onDeleteChat={noop} onDeleteChats={noop}
          onHighlightChat={noop} />));
    ` },
  });
  const stylesheet = path.join(root, "src/app/globals.css");
  const { css } = await postcss([tailwindcss({ base: root })]).process(fs.readFileSync(stylesheet, "utf8"), { from: stylesheet });
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());

  const open = async (activeChatId) => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("https://rail.test/**", (route) => route.fulfill({
      contentType: "text/html",
      body: '<html data-theme="light"><body style="margin:0"><main style="display:flex;height:100vh"></main></body></html>',
    }));
    await page.goto("https://rail.test/");
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.evaluate((id) => window.renderRail(id), activeChatId);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return { page, errors };
  };
  const rail = (page) => page.evaluate(() => {
    const scroller = document.querySelector("aside .overflow-y-auto");
    return {
      scrollHeight: scroller.scrollHeight,
      rows: document.querySelectorAll("li.bb-neu-conversation-row").length,
    };
  });

  const { page, errors } = await open("conv_2");
  const initial = await rail(page);
  assert.ok(initial.rows < 150, `only rows near the view are drawn (drew ${initial.rows})`);

  // Dragging the scrollbar into undrawn rows: every frame shows rows, and the
  // view stays where it was dragged instead of being carried further down.
  const jump = await page.evaluate(async () => {
    const scroller = document.querySelector("aside .overflow-y-auto");
    const wanted = Math.round((scroller.scrollHeight - scroller.clientHeight) / 2);
    scroller.scrollTop = wanted;
    const blank = [];
    for (let frame = 0; frame < 4; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const box = scroller.getBoundingClientRect();
      let misses = 0;
      for (let i = 1; i <= 5; i++) {
        const hit = document.elementFromPoint(box.left + 60, box.top + (box.height * i) / 6);
        if (!hit?.closest("li.bb-neu-conversation-row")) misses++;
      }
      blank.push(misses);
    }
    return { blank, wanted, scrollTop: scroller.scrollTop };
  });
  assert.deepEqual(jump.blank, [0, 0, 0, 0]);
  assert.equal(jump.scrollTop, jump.wanted);
  const middle = await rail(page);
  assert.ok(middle.rows < 1127, "rows past the view stay undrawn");

  // Once every row is drawn, the list is exactly as tall as the spacer promised.
  await page.evaluate(() => {
    const scroller = document.querySelector("aside .overflow-y-auto");
    scroller.scrollTop = scroller.scrollHeight;
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const full = await rail(page);
  assert.equal(full.rows, 1127);
  assert.ok(Math.abs(full.scrollHeight - initial.scrollHeight) <= 1,
    `the scrollbar did not change (${initial.scrollHeight} → ${full.scrollHeight})`);
  assert.deepEqual(errors, []);
  await page.close();

  // The open chat is drawn wherever it sits in Recents.
  const deep = await open("conv_900");
  assert.equal(await deep.page.locator("li.bb-neu-conversation-row-selected").count(), 1);
  assert.match(await deep.page.locator("li.bb-neu-conversation-row-selected").textContent(), /Chat number 900/);
  assert.deepEqual(deep.errors, []);
  await deep.page.close();
});
