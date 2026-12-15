// Compare the previous in-memory response with the file response used by
// the stored-file routes. No network, authentication or UI work is timed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileContentResponse } from "../src/lib/file-content-response.ts";

const output = process.argv[2];
assert(output && !existsSync(output), "Supply a fresh local output path");
assert(global.gc, "Run with --expose-gc for isolated ArrayBuffer readings");
const size = 32 * 1024 * 1024;
const pairs = 10;
const directory = mkdtempSync(join(tmpdir(), "bb-file-response-"));
const path = join(directory, "fixture.bin");
const headers = { "content-type": "application/octet-stream" };
const request = new Request("http://fixture.test/download");
const observations = [];
const round = value => Math.round(value * 100) / 100;
async function sample(streaming) {
  global.gc();
  const before = process.memoryUsage().arrayBuffers;
  const digest = createHash("sha256");
  let bytes = 0;
  const start = performance.now();
  const response = streaming ? fileContentResponse(request, path, size, headers)
    : new Response(new Uint8Array(readFileSync(path)), { headers });
  const reader = response.body.getReader();
  const first = await reader.read();
  const firstMs = round(performance.now() - start);
  const bufferDeltaAtFirst = process.memoryUsage().arrayBuffers - before;
  for (let item = first; !item.done; item = await reader.read()) {
    bytes += item.value.byteLength;
    digest.update(item.value);
  }
  const totalMs = round(performance.now() - start);
  assert.equal(bytes, size);
  return { hash: digest.digest("hex"), firstMs, totalMs, bufferDeltaAtFirst, firstBytes: first.value.length };
}
try {
  const fd = openSync(path, "wx");
  try { ftruncateSync(fd, size); } finally { closeSync(fd); }
  let expected;
  for (let pair = 0; pair <= pairs; pair++) {
    for (const streaming of pair % 2 ? [true, false] : [false, true]) {
      const { hash, ...row } = await sample(streaming);
      expected ??= hash;
      assert.equal(hash, expected);
      if (pair) observations.push({ pair, streaming, ...row });
    }
  }
  writeFileSync(output, JSON.stringify({
    node: process.version, size, warmupPairs: 1, pairs, observations,
  }, null, 2) + "\n", { flag: "wx" });
} finally {
  if (existsSync(path)) unlinkSync(path);
  rmdirSync(directory);
}
