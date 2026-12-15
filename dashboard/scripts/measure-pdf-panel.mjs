// One synthetic document per fresh browser context. First opens include
// pointer entry, focus and a real keystroke. Reopens must keep the draft.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { assistantBundle, panelPage } from "../tests/helpers/pdf-assistant-panel.mjs";

const output = process.argv[2];
assert(output, "Specify an unused JSON report path");
const mode = process.argv[3] ?? "1";
assert(["1", "catalog"].includes(mode));
const scripts = await Promise.all(["0", mode].map(assistantBundle));
const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
const samples = [];
const round = value => Math.round(value * 100) / 100;
async function run(candidate, hover) {
  const { page, reader, button, composer, reads, errors, activate } = await panelPage(browser, scripts[+candidate]);
  try {
    const session = await page.context().newCDPSession(page);
    await session.send("Performance.enable");
    await page.waitForTimeout(1400);
    assert.equal(await composer.count(), candidate && mode === "1" ? 0 : 1);
    assert.equal(await reader.isVisible(), false);
    await session.send("HeapProfiler.collectGarbage");
    const { metrics } = await session.send("Performance.getMetrics");
    const byName = name => metrics.find(m => m.name === name).value;
    const before = {
      requests: [...reads.values()].reduce((a, b) => a + b, 0),
      heapBytes: byName("JSHeapUsedSize"), nodes: byName("Nodes"), listeners: byName("JSEventListeners"),
      canvases: await reader.locator("canvas").count(),
    };
    if (hover) {
      await button.hover();
      await page.waitForTimeout(100);
      assert.equal(await composer.count(), 1);
    }
    const measure = async () => {
      const row = await activate();
      assert(Object.values(row).every(v => Number.isFinite(v) && v >= 0));
      return { down: round(row.down), click: round(row.click), enter: round(row.enter) };
    };
    const first = await measure();
    await page.keyboard.type("Keep this draft");
    assert.equal(await composer.inputValue(), "Keep this draft");
    const reopens = [];
    const original = await composer.elementHandle();
    for (let i = 0; i < 5; i++) {
      await reader.getByRole("button", { name: "Close PDF assistant" }).click();
      await page.mouse.move(1100, 800);
      reopens.push(await measure());
      assert.equal(await composer.inputValue(), "Keep this draft");
      assert(await composer.evaluate((el, original) => el === original, original));
    }
    assert.deepEqual(errors, []);
    return { candidate, hover, before, first, reopens };
  } finally { await page.close(); }
}

try {
  for (const hover of [false, true]) {
    for (let i = 0; i < 6; i++) {
      for (const candidate of [i % 2 !== 0, i % 2 === 0]) {
        const row = await run(candidate, hover);
        samples.push({ pair: i, ...row });
        console.log(i, hover, candidate, row.before.requests, row.before.heapBytes, row.first);
      }
    }
  }
  writeFileSync(output, JSON.stringify({ browser: browser.version(), mode, samples }, null, 2) + "\n", { flag: "wx" });
} finally { await browser.close(); }
