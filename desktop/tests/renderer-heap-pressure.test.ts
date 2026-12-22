import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  HEAP_PRESSURE_RATIO,
  HEAP_SAMPLE_GAP_MS,
  RendererHeapPressure,
  latestBackgroundTabId,
  readHeapUsage,
} from "../src/main/renderer-heap-pressure";

const limitKiB = 259 * 1024;
const full = { usedKiB: Math.ceil(limitKiB * HEAP_PRESSURE_RATIO), limitKiB };
const roomy = { usedKiB: Math.floor(limitKiB * 0.5), limitKiB };

test("a renderer counts as pressured only after consecutive nearly-full readings", () => {
  const heaps = new RendererHeapPressure();
  heaps.record(7, full, 0);
  assert.equal(heaps.pressured(7, 0), false, "one reading may be short-lived garbage");
  heaps.record(7, full, 60_000);
  assert.equal(heaps.pressured(7, 60_000), true);
  assert.equal(heaps.pressured(8, 60_000), false, "pressure belongs to one process");
});

test("Memory Saver keeps its idle threshold while leaving room for bursts and explicit policies", () => {
  const managed = new RendererHeapPressure(true);
  const ordinary = new RendererHeapPressure(false);
  const burst = { usedKiB: 225 * 1024, limitKiB: 771 * 1024 };
  for (const heaps of [managed, ordinary]) {
    heaps.record(7, burst, 0);
    heaps.record(7, burst, 60_000);
  }
  assert.equal(managed.pressured(7, 60_000), true);
  assert.equal(ordinary.pressured(7, 60_000), false);
  managed.record(7, { ...burst, usedKiB: 175 * 1024 }, 120_000);
  assert.equal(managed.pressured(7, 120_000), false);
});

test("a roomy reading clears the streak, and stale readings do not chain", () => {
  const heaps = new RendererHeapPressure();
  heaps.record(7, full, 0);
  heaps.record(7, roomy, 60_000);
  heaps.record(7, full, 120_000);
  assert.equal(heaps.pressured(7, 120_000), false);

  const stale = new RendererHeapPressure();
  stale.record(7, full, 0);
  stale.record(7, full, HEAP_SAMPLE_GAP_MS + 1);
  assert.equal(stale.pressured(7, HEAP_SAMPLE_GAP_MS + 1), false);
  stale.record(7, full, HEAP_SAMPLE_GAP_MS + 60_000);
  assert.equal(stale.pressured(7, HEAP_SAMPLE_GAP_MS + 60_000), true);
  assert.equal(stale.pressured(7, 2 * HEAP_SAMPLE_GAP_MS + 60_001), false, "pressure expires without fresh readings");
});

test("an unanswered probe keeps what was known, and relief starts over", () => {
  const heaps = new RendererHeapPressure();
  heaps.record(7, full, 0);
  heaps.record(7, full, 60_000);
  heaps.record(7, undefined, 120_000);
  assert.equal(heaps.pressured(7, 120_000), true, "a renderer busy collecting garbage answers late");
  heaps.relieved(7);
  assert.equal(heaps.pressured(7, 120_000), false, "the next unload needs fresh evidence");
  heaps.record(7, full, 180_000);
  heaps.record(7, full, 240_000);
  heaps.retain(new Set([9]));
  assert.equal(heaps.pressured(7, 240_000), false, "a process with no hidden app tab is forgotten");
});

test("only well-formed preload answers are read", () => {
  assert.deepEqual(readHeapUsage({ usedKiB: 10, limitKiB: 20 }), { usedKiB: 10, limitKiB: 20 });
  for (const bad of [null, undefined, 3, "x", {}, { usedKiB: 1 }, { usedKiB: -1, limitKiB: 2 },
    { usedKiB: 1, limitKiB: 0 }, { usedKiB: Number.NaN, limitKiB: 2 }, { usedKiB: "1", limitKiB: 2 }]) {
    assert.equal(readHeapUsage(bad), undefined);
  }
});

test("the tab left most recently is the one heap relief never takes", () => {
  assert.equal(latestBackgroundTabId([
    { id: 1, backgroundSince: 100 },
    { id: 2 },
    { id: 3, backgroundSince: 300 },
    { id: 4, backgroundSince: 200 },
  ]), 3);
  assert.equal(latestBackgroundTabId([{ id: 2 }]), undefined);
});

test("the idle sweep asks app renderers through the preload, never through the page", () => {
  const root = path.join(__dirname, "..", "..");
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
  const preload = read("src/preload/preload.ts");
  const manager = read("src/main/tab-manager.ts");
  // The answer goes back over IPC from the isolated preload; nothing is exposed to page scripts.
  assert.match(preload, /ipcRenderer\.on\(PRELOAD_IPC_CHANNELS\.heapUsageRequest,[\s\S]{0,200}process\.getHeapStatistics\(\)/);
  assert.match(manager, /const heapPressured = await this\.sampleRendererHeaps\(delay\);/);
  // Heap relief keeps every safety check of the ordinary idle unload.
  assert.match(manager, /if \(!valid\(\) \|\| !await this\.canUnloadIdleTab\(tab\) \|\| !valid\(\)\) continue;/);
  // Only Breadboard's own app pages are asked; a dormant tab is never woken to answer.
  assert.match(manager, /const page = existingContents\(tab\);\s*if \(!page \|\| tab\.browser \|\| tab\.sharedChrome \|\| page\.isDestroyed\(\) \|\|\s*!isTabPageUrl\(this\.options\.allowed, tab\.url\)\) return undefined;/);
});
