import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";

const root = path.resolve(import.meta.dirname, "..");
const workspace = fs.readFileSync(path.join(root, "src/app/gardens/[clusterSlug]/workspace-client.tsx"), "utf8");
// The Gardens workspace root, as shipped. The page broke through this exact box.
const rootClass = workspace.match(/<div className="(h-screen [^"]*overflow-hidden[^"]*)">\s*\{\/\* Header \*\/\}/)?.[1];
assert.ok(rootClass, "Gardens workspace root class not found");

// The send button's metal-fx glow is an absolute canvas 41px wider than the
// button on every side; near the bottom edge it overflows the page root.
const html = `<!doctype html><html><body>
  <div class="${rootClass}" id="page">
    <header class="breadboard-flower-navbar relative flex shrink-0" style="height:52px">navbar</header>
    <div class="relative flex flex-1 min-h-0 flex-col">
      <main class="flex flex-1 flex-col overflow-y-auto" id="chat">
        ${Array.from({ length: 40 }, (_, i) => `<div data-index="${i}" style="flex:0 0 80px">message ${i}</div>`).join("")}
      </main>
      <div class="relative" style="height:48px;margin-bottom:8px">
        <button id="send" style="width:48px;height:48px">Send</button>
        <canvas class="metal-fx-glow-canvas" style="position:absolute;left:-41px;top:-41px;width:130px;height:130px"></canvas>
      </div>
    </div>
  </div>
</body></html>`;

test("a viewport-height page stays put when a chat jump or focus would scroll it", { timeout: 60_000 }, async (t) => {
  const stylesheet = path.join(root, "src/app/globals.css");
  const css = (await postcss([tailwindcss({ base: root })]).process(fs.readFileSync(stylesheet, "utf8"), { from: stylesheet })).css;
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.setContent(html);
  await page.addStyleTag({ content: css });

  const state = await page.evaluate(() => {
    const shell = document.getElementById("page");
    const chat = document.getElementById("chat");
    const before = { height: shell.getBoundingClientRect().height, overflows: shell.scrollHeight > shell.clientHeight };
    // Chat rail and search jumps.
    chat.querySelector('[data-index="25"]').scrollIntoView({ block: "start" });
    const afterJump = shell.scrollTop;
    document.getElementById("send").focus();
    shell.scrollTop = 40;
    return {
      before,
      afterJump,
      after: shell.scrollTop,
      documentScroll: document.scrollingElement.scrollTop,
      navbarTop: document.querySelector("header").getBoundingClientRect().top,
      shellBottom: shell.getBoundingClientRect().bottom,
      chatScroll: chat.scrollTop,
      overflow: getComputedStyle(shell).overflowY,
    };
  });

  // The setup must reproduce the bug's precondition, or the rest proves nothing.
  assert.equal(state.before.height, 800);
  assert.ok(state.before.overflows, "the glow should overflow the page root");
  assert.equal(state.afterJump, 0, "a chat jump scrolled the whole page");
  assert.equal(state.after, 0);
  assert.equal(state.documentScroll, 0);
  assert.equal(state.navbarTop, 0);
  assert.equal(state.shellBottom, 800);
  // The jump itself still lands, inside the chat.
  assert.ok(state.chatScroll > 0);
  assert.equal(state.overflow, "clip");
});
