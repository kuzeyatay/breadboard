import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { assistantBundle, panelPage } from "./helpers/pdf-assistant-panel.mjs";

async function selectPassage(page, name) {
  await page.locator(".textLayer span").evaluate(span => {
    const range = document.createRange();
    range.selectNodeContents(span.firstChild);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    span.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", shiftKey: true, bubbles: true }));
  });
  await page.getByRole("button", { name, exact: true }).click();
}

test("PDF assistant startup preserves input, restoration and selection", { timeout: 90000 }, async t => {
  const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
  t.after(() => browser.close());
  const run = (bundle, scenario, name, verify) => t.test(name, async () => {
    const state = await panelPage(browser, bundle, scenario);
    try {
      await verify(state);
      assert.deepEqual(state.errors, []);
    } finally { await state.page.close(); }
  });

  await run(await assistantBundle(), "empty", "default keeps the hidden composer ready", async ({ composer }) => {
    assert.equal(await composer.count(), 1);
    assert(await composer.isHidden());
  });

  const catalog = await assistantBundle("catalog");
  await run(catalog, "empty", "holding speculative reads preserves the editor and starts each catalog once", async ({ page, composer, button, reads, activate }) => {
    const urls = ["/api/hermes/commands", "/api/hermes/skills", "/api/hermes/agency-agents",
      "/api/bots", "/api/chatmock/account", "/api/chatmock/accounts", "/api/cliproxy/status", "/api/chatmock/providers"];
    const original = await composer.elementHandle();
    await page.waitForTimeout(1250);
    for (const url of urls) assert.equal(reads.get(url), undefined, url);
    const promises = urls.map(url => page.waitForRequest(req => new URL(req.url()).pathname === url));
    await Promise.all([button.focus(), ...promises]);
    await activate();
    await page.keyboard.type("My first question");
    assert.equal(await composer.inputValue(), "My first question");
    assert(await composer.evaluate((el, original) => el === original, original));
    for (const url of urls) assert.equal(reads.get(url), 1, url);
  });

  const trial = await assistantBundle("1");
  await run(trial, "empty", "keyboard activation prepares once and retains the draft", async ({ page, button, composer, reader, activate }) => {
    assert.equal(await composer.count(), 0);
    await button.focus();
    await composer.waitFor({ state: "attached" });
    assert(await composer.isHidden());
    const original = await composer.elementHandle();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches("#pdf-assistant-panel textarea"));
    await page.keyboard.type("Keep my question");
    await reader.getByRole("button", { name: "Close PDF assistant" }).click();
    await activate();
    assert.equal(await composer.inputValue(), "Keep my question");
    assert(await composer.evaluate((el, original) => el === original, original));
  });

  await run(trial, "draft", "an unsent question prepares the hidden composer", async ({ composer, activate }) => {
    assert.equal(await composer.inputValue(), "Unsent question");
    assert(await composer.isHidden());
    await activate();
    assert.equal(await composer.inputValue(), "Unsent question");
  });

  for (const scenario of ["session", "launch", "event"]) {
    await run(trial, scenario === "event" ? "empty" : scenario, `restored conversation from ${scenario}`, async ({ page, reader, composer, activate }) => {
      if (scenario === "session") {
        await composer.waitFor({ state: "attached" });
        assert(await composer.isHidden());
        await activate();
      }
      if (scenario === "event") {
        const launch = slug => page.evaluate(pageSlug => {
          window.dispatchEvent(new CustomEvent("breadboard:chat-surface-launch", {
            detail: { conversationId: "conv_fixture", launch: { kind: "pdf", pageSlug } },
          }));
          return new Promise(resolve => requestAnimationFrame(() => resolve()));
        }, slug);
        await launch("another");
        assert.equal(await composer.count(), 0);
        await launch("fixture");
      }
      await reader.getByText("Restored question", { exact: true }).waitFor();
      assert(await composer.isVisible());
    });
  }

  await run(trial, "empty", "Ask in chat opens and focuses the selected passage", async ({ page, reader, composer }) => {
    assert.equal(await composer.count(), 0);
    await selectPassage(page, "Ask in chat");
    const context = reader.locator('[aria-label="Ask in chat context"]');
    await context.waitFor();
    assert.match(await context.textContent(), /Measured passage/);
    await page.waitForFunction(() => document.activeElement?.matches("#pdf-assistant-panel textarea"));
    assert(await composer.isVisible());
  });

  for (const scenario of ["empty", "embedded"]) {
    await run(trial, scenario, `Ask here works over the ${scenario} reader`, async ({ page, composer, button, reader }) => {
      assert.equal(await button.count(), scenario === "embedded" ? 0 : 1);
      assert.equal(await composer.count(), scenario === "embedded" ? 1 : 0);
      await selectPassage(page, "Ask here");
      await page.locator('[aria-label="Answer about highlighted text"]').waitFor();
      assert(await reader.isHidden());
    });
  }
});
