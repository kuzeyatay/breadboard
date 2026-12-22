// node --expose-gc qa/memory/bench-inactive-data.mjs
// Measure retained JS data, not process private RAM. Generated inputs only.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createThumbnailCache } from "../../dashboard/src/app/components/attachment-thumbnail-cache.ts";
import { streamOwnedBytes } from "../../dashboard/src/lib/node-stream-to-web.ts";
import { enableNoteTextDiskCache, forgetNoteTextsInMemory, openNoteTexts } from "../../dashboard/src/lib/note-text-cache.ts";

assert.ok(global.gc, "Run this fixture with --expose-gc");
function heap() {
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed;
}

const cases = [];
// Measure construction and draining of an already authorized, saved PDF.
// Exclude the SQLite result itself from additional byte allocations.
for (const mode of ["direct", "stream"]) {
  const bytes = Buffer.alloc(16 * 1024 * 1024, 97);
  const samples = [];
  for (let trial = 0; trial < 8; trial++) {
    heap();
    const before = process.memoryUsage().arrayBuffers;
    const start = performance.now();
    const response = new Response(mode === "stream" ? streamOwnedBytes(bytes) : bytes, {
      headers: { "Content-Type": "application/pdf", "Content-Length": String(bytes.length) },
    });
    const extra = process.memoryUsage().arrayBuffers - before;
    let length = 0;
    for await (const chunk of response.body) {
      assert.equal(chunk.at(-1), 97);
      length += chunk.byteLength;
    }
    assert.equal(length, bytes.length);
    if (trial) samples.push({ extra, ms: performance.now() - start });
  }
  const median = key => samples.map(sample => sample[key]).sort((a, b) => a - b)[3];
  cases.push({ kind: "saved PDF response", mode, inputMiB: bytes.length / 2**20,
    extraArrayBufferMiB: median("extra") / 2**20, ms: median("ms") });
}

for (const [mode, bytes, count] of [["unbounded", Infinity, Infinity], ["bounded", undefined, undefined]]) {
  const acquire = createThumbnailCache(bytes, count);
  const start = heap();
  const build = async () => ({ kind: "image", src: Buffer.alloc(96 * 1024, 97).toString("base64") });
  const retained = acquire("mounted", build);
  await retained.promise;
  for (let i = 0; i < 500; i++) {
    const card = acquire(String(i), build);
    await card.promise;
    card.release();
  }
  assert.equal(acquire("mounted", build).promise, retained.promise);
  const delta = heap() - start;
  // Keep the registry reachable until after measuring.
  const last = acquire("499", async () => { throw Error("most recent card was evicted"); });
  assert.equal((await last.promise).kind, "image");
  cases.push({ kind: "thumbnails", mode, count: 500, retainedHeapMiB: delta / 2**20 });
}

enableNoteTextDiskCache(null);
const original = fs.readFileSync;
let reads = 0;
const note = Buffer.alloc(8192, 97);
const names = Array.from({ length: 1_000 }, (_, i) => i + ".md");
const stat = { size: note.length, mtimeMs: 1 };
const temp = fs.mkdtempSync(path.join(tmpdir(), "breadboard-reload-"));
const diskEntry = path.join(temp, "cache", "garden-notes", "2.json");
let diskReads = 0;
function scan(i) {
  const texts = openNoteTexts(path.resolve("fixture", String(i)));
  for (const name of names) texts.read(name, "fixture:note", stat);
  texts.finish(names);
}
try {
  fs.readFileSync = (file, ...args) => {
    if (file === diskEntry) diskReads++;
    if (file !== "fixture:note") return original(file, ...args);
    reads++;
    return note.toString();
  };
  scan(0);
  forgetNoteTextsInMemory();
  const start = heap();
  for (let count = 1; count <= 13; count++) {
    scan(count);
    if ([1, 3, 12, 13].includes(count)) {
      cases.push({ kind: "note text only", count, retainedHeapMiB: (heap() - start) / 2**20 });
    }
  }
  const before = reads;
  scan(2);
  cases.push({ kind: "return to Garden 2", reread: reads - before });
  assert.equal(reads, before);
  // Model what a lower byte ceiling would do to just this Garden. A
  // worker has no disk cache. A server may have a completed snapshot.
  forgetNoteTextsInMemory();
  scan(2);
  assert.equal(reads - before, names.length);
  cases.push({ kind: "worker after eviction", reread: reads - before });
  enableNoteTextDiskCache(temp);
  forgetNoteTextsInMemory();
  scan(2);
  for (let i = 0; i < 250 && !fs.existsSync(diskEntry); i++) await wait(20);
  assert.ok(fs.existsSync(diskEntry));
  diskReads = 0; // Exclude the initial miss before the cache file existed.
  const warm = [], cold = [];
  const serverStart = reads;
  for (let i = 0; i < 9; i++) {
    let start = performance.now();
    scan(2);
    warm.push(performance.now() - start);
    forgetNoteTextsInMemory();
    start = performance.now();
    scan(2);
    cold.push(performance.now() - start);
  }
  assert.equal(reads, serverStart);
  assert.equal(diskReads, cold.length);
  const median = xs => xs.toSorted((a, b) => a - b)[4];
  cases.push({ kind: "server with saved text", warmMs: median(warm), afterEvictionMs: median(cold),
    bytesReadPerEviction: fs.statSync(diskEntry).size });
} finally {
  fs.readFileSync = original;
  forgetNoteTextsInMemory();
  enableNoteTextDiskCache(null);
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
console.log(JSON.stringify({ node: process.version, cases }, null, 2));
