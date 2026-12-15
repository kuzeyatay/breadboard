// Isolate browser input preparation. The optional upload goes to loopback.
// The CDP counter covers backing stores in this JS isolate, separate from the
// browser's native snapshot and Windows private commitment.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { assertWindowsCommitHeadroom } from "../../desktop/scripts/commit-preflight.mjs";
import { isolatedBrowser } from "../tests/helpers/pdf-return.mjs";

const output = process.argv[2];
const partialRequest = process.argv[3] === "--partial-request";
const blobRequest = process.argv[3] === "--blob-request";
assert(output && !existsSync(output), "Supply a fresh local output path");
const length = 16 * 1024 * 1024;
const pairs = 20;
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/pdf-save-client.ts", import.meta.url))],
  format: "iife", globalName: "pdfSaves", platform: "browser", bundle: true, write: false,
});
assertWindowsCommitHeadroom({ operation: "PDF browser input test", estimateMb: 1536 });
const browser = await isolatedBrowser();
const observations = [];
const expected = blobRequest ? Buffer.alloc(length, 0x5a) : null;
const server = createServer(async (req, res) => {
  if (req.method === "GET") return res.end("<!doctype html>");
  if (!expected || req.method !== "PUT" || req.url !== "/file" || req.headers["content-type"] !== "application/pdf") {
    res.writeHead(400).end();
    return;
  }
  let offset = 0;
  for await (const chunk of req) {
    if (!expected.subarray(offset, offset + chunk.length).equals(chunk)) {
      res.writeHead(422).end();
      return;
    }
    offset += chunk.length;
  }
  res.writeHead(offset === length ? 204 : 422).end();
});
try {
  const page = await browser.newPage();
  if (blobRequest) {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    await page.goto("http://127.0.0.1:" + server.address().port);
  }
  const cdp = await page.context().newCDPSession(page);
  const storage = async () => {
    const { backingStorageSize } = await cdp.send("Runtime.getHeapUsage");
    assert(Number.isSafeInteger(backingStorageSize), "Backing storage measurement unavailable");
    return backingStorageSize;
  };
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(size => {
    window.whole = new Uint8Array(size).fill(0x5a);
    window.range = new Uint8Array(size + 2).fill(0xff).subarray(1, -1).fill(0x5a);
  }, length);
  for (const kind of ["request", "blob"]) {
    for (let pair = 0; pair <= pairs; pair++) {
      for (const candidate of pair % 2 ? [true, false] : [false, true]) {
        await cdp.send("HeapProfiler.collectGarbage");
        const before = await storage();
        const result = await page.evaluate(({ candidate, kind, partialRequest, blobRequest }) => {
          const whole = kind === "request" && !partialRequest && !blobRequest;
          const bytes = whole ? window.whole : window.range;
          window.bytes = bytes;
          const start = performance.now();
          const input = !candidate ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
            : whole ? bytes.buffer : window.pdfSaves.pdfBodyView(bytes);
          const options = { type: "application/pdf" };
          const snapshot = kind === "request"
            ? new Request(blobRequest ? "/file" : "https://example.test/file", {
              method: "PUT", headers: { "Content-Type": options.type },
              body: blobRequest && candidate ? new Blob([input], options) : input,
            }) : new Blob([input], options);
          const elapsedMs = performance.now() - start;
          // Hold both inputs until the same measurement boundary in each arm.
          window.measured = { input, snapshot };
          return { elapsedMs, sharedInput: (input.buffer ?? input) === bytes.buffer };
        }, { kind, candidate, partialRequest, blobRequest });
        const backingDelta = await storage() - before;
        assert.equal(result.sharedInput, candidate);
        const check = await page.evaluate(async upload => {
          const { snapshot } = window.measured;
          window.measured = null;
          window.bytes[0] = 0;
          if (upload) {
            const start = performance.now();
            const response = await fetch(snapshot);
            const uploadMs = performance.now() - start;
            window.bytes[0] = 0x5a;
            return { intact: response.status === 204, uploadMs };
          }
          const copy = new Uint8Array(await snapshot.arrayBuffer());
          window.bytes[0] = 0x5a;
          if (copy.length !== window.bytes.length) return { intact: false };
          for (let i = 0; i < copy.length; i++) if (copy[i] !== 0x5a) return { intact: false };
          return { intact: true };
        }, blobRequest && kind === "request");
        assert(check.intact, "Wrong range or mutated browser snapshot");
        if (check.uploadMs !== undefined) result.totalMs = result.elapsedMs + check.uploadMs;
        if (pair) observations.push({ kind, pair, candidate, ...result, backingDelta });
      }
    }
  }
  writeFileSync(output, JSON.stringify({
    browser: browser.version(), length, pairs, partialRequest, blobRequest, warmupPairs: 1, observations,
  }, null, 2) + "\n", { flag: "wx" });
} finally {
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await browser.close();
}
