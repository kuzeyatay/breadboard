import assert from "node:assert/strict";

// The generated 64-page document fills each sheet with a unique green value.
// Canvas dimensions estimate pixel storage. They are not Windows private bytes.
export async function inspectPdfCache(page, waitForPage) {
  const jump = async n => {
    const field = page.getByLabel("Page number");
    await field.fill(String(n));
    await field.press("Enter");
    await waitForPage(n);
  };
  for (let n = 4; n <= 13; n++) await jump(n);
  await page.waitForFunction(() => window.renderedPages.some(event => event.page === 14));

  const result = await page.evaluate(() => {
    const api = window.__breadboardTabLifecycle;
    const pages = () => [...document.querySelectorAll(".page[data-page-number] canvas")]
      .filter(el => el.width && el.height)
      .map(el => ({ id: Number(el.closest(".page").dataset.pageNumber), bytes: el.width * el.height * 4 }));
    const current = document.querySelector('.page[data-page-number="13"] canvas');
    const pageById = id => document.querySelector('.page[data-page-number="' + id + '"]');
    const record = api.snapshot();
    const before = pages();
    const cold = before.filter(p => p.id < 11);
    if (cold.length < 3) throw Error("No distant pages in the cache");
    // A real form in an otherwise idle document must not be reset.
    const input = document.createElement("input");
    input.value = "unsaved";
    pageById(cold[0].id).append(input);
    const activeVeto = !api.setSleeping(true);
    window.setCovered(true);
    const canvases = [...document.querySelectorAll(".page[data-page-number] canvas")];
    const start = performance.now();
    const slept = api.setSleeping(true);
    const sleepMs = performance.now() - start;
    const after = pages();
    const released = canvases.filter(el => !el.isConnected && el.width === 0 && el.height === 0).length;
    // A previous draw of the destination must not satisfy the return check.
    const distant = cold[1].id;
    if (!after.some(p => p.id === distant)) {
      window.renderedPages = window.renderedPages.filter(event => event.page !== distant);
    }
    const retained = input.isConnected && input.value === "unsaved";
    input.remove();
    const unchanged = current === pageById(13).querySelector("canvas");
    window.setCovered(false);
    const woke = !document.documentElement.dataset.breadboardSleeping;
    const restored = api.snapshot();
    const round = value => Math.round(value * 10) / 10;
    const total = rows => round(rows.reduce((sum, row) => sum + row.bytes, 0) / 1048576);
    return { before: before.map(p => p.id), after: after.map(p => p.id),
      beforeMiB: total(before), afterMiB: total(after), sleepMs: round(sleepMs),
      activeVeto, slept, woke, retained, unchanged, record, restored, distant, released };
  });
  assert(result.slept && result.woke && result.unchanged && result.retained && result.activeVeto, JSON.stringify(result));
  assert.equal(result.record?.page, 13);
  assert.deepEqual(result.restored, result.record);
  assert.equal(result.released, result.before.length - result.after.length);
  for (const n of [11, 12, 13, 14]) assert(result.after.includes(n), JSON.stringify(result));

  await page.evaluate(() => window.addEventListener("pointerdown", e => {
    if (e.isTrusted) window.down = performance.now();
  }, { once: true, capture: true }));
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await waitForPage(14);
  const nextMs = await page.evaluate(() => window.readyCheckAt - window.down);
  assert(nextMs >= 0);
  await page.evaluate(() => window.addEventListener("keydown", e => {
    if (e.isTrusted && e.key === "Enter") window.enter = performance.now();
  }, { capture: true }));
  await jump(result.distant);
  const { jumpMs, color } = await page.evaluate(n => {
    const canvas = document.querySelector('.page[data-page-number="' + n + '"] canvas');
    const pixel = canvas.getContext("2d").getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return { jumpMs: window.readyCheckAt - window.enter, color: [...pixel] };
  }, result.distant);
  assert(jumpMs >= 0);
  assert(Math.abs(color[1] - result.distant * 255 / 80) <= 2 && color[3] === 255, JSON.stringify(color));
  return { before: result.before, after: result.after, released: result.released, distant: result.distant,
    beforeMiB: result.beforeMiB, afterMiB: result.afterMiB,
    sleepMs: result.sleepMs, nextMs: Math.round(nextMs * 10) / 10, jumpMs: Math.round(jumpMs * 10) / 10 };
}
