import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

const bundle = await build({ entryPoints: [path.resolve(import.meta.dirname, "../src/lib/storage/scratch.ts")], bundle: true, platform: "node", format: "cjs", packages: "external", write: false });
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { SharedTempSweeper } = module.exports;
const DAY = 86_400_000;
// Creation times cannot be backdated, so the sweep runs at a clock 20 days ahead
// and every timestamp below is relative to it.
const NOW = Date.now() + 20 * DAY;

function tree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-temp-sweep-")), temp = path.join(root, "runtime-v2", "temp");
  fs.mkdirSync(temp, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (relative, ageDays) => {
    const file = path.join(temp, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "x".repeat(5000));
    const when = new Date(NOW - ageDays * DAY);
    for (let p = file; p !== temp; p = path.dirname(p)) fs.utimesSync(p, when, when);
    return file;
  };
  return { root, temp, put };
}

async function sweep(root, now = NOW) {
  const sweeper = new SharedTempSweeper(7), total = { filesRemoved: 0, bytesReleased: 0 };
  for (let i = 0; i < 50; i++) { const r = await sweeper.step(root, () => false, now); total.filesRemoved += r.filesRemoved; total.bytesReleased += r.bytesReleased; }
  return total;
}

test("temp untouched for a week is removed; recent temp, recent descendants and scratch stay", async t => {
  const f = tree(t);
  f.put("old-dump.json", 10);
  f.put("old-extract/a/b/c.bin", 9);
  f.put("mixed/old.bin", 12); f.put("mixed/fresh/new.bin", 1);
  f.put("today.bin", 0);
  f.put("storage-scratch/presentation-render-x/old.png", 30);
  const result = await sweep(f.root);
  assert.equal(fs.existsSync(path.join(f.temp, "old-dump.json")), false);
  assert.equal(fs.existsSync(path.join(f.temp, "old-extract")), false);
  assert.equal(fs.existsSync(path.join(f.temp, "mixed", "old.bin")), true, "one recent file keeps the whole entry");
  assert.equal(fs.existsSync(path.join(f.temp, "today.bin")), true);
  assert.equal(fs.existsSync(path.join(f.temp, "storage-scratch", "presentation-render-x", "old.png")), true);
  assert.equal(result.filesRemoved, 2);
  assert.deepEqual(fs.readdirSync(f.temp).filter(name => name.startsWith(".breadboard-expiring-")), []);
});

test("links inside expiring temp are removed without touching their targets", async t => {
  const f = tree(t), outside = fs.mkdtempSync(path.join(os.tmpdir(), "bb-temp-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
  f.put("tool/old.bin", 10);
  fs.symlinkSync(outside, path.join(f.temp, "tool", "link"), process.platform === "win32" ? "junction" : "dir");
  const old = new Date(NOW - 10 * DAY);
  fs.utimesSync(path.join(f.temp, "tool"), old, old);
  await sweep(f.root);
  assert.equal(fs.existsSync(path.join(f.temp, "tool")), false);
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep");
});

test("an interrupted removal is finished by a later pass", async t => {
  const f = tree(t), aside = path.join(f.temp, ".breadboard-expiring-123e4567-e89b-12d3-a456-426614174000");
  fs.mkdirSync(path.join(aside, "deep"), { recursive: true }); fs.writeFileSync(path.join(aside, "deep", "left.bin"), "x");
  await sweep(f.root);
  assert.equal(fs.existsSync(aside), false);
});
