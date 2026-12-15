// node dashboard/scripts/measure-pdf-thumbnail-streaming.mjs [--runs=5] [--fallback]
// Add --check to verify the PDF, ranges and JS bundles without opening a browser.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { parseRangeHeader } from "../src/lib/http-range.ts";

const { values } = parseArgs({ options: {
  runs: { type: "string", default: "5" }, check: { type: "boolean" }, fallback: { type: "boolean" },
} });
const runs = Number(values.runs);
assert.ok(Number.isSafeInteger(runs) && runs > 0, "Use --runs=<positive integer>");

// Two vector colors on page one make blank renders detectable. Only page
// two references the 2048 × 2048 uncompressed RGB image before the xref.
function makePdf() {
  const parts = [], offsets = [0];
  let length = 0;
  function append(value) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "ascii");
    length += bytes.length;
    parts.push(bytes);
  }
  function object(body, stream) {
    const id = offsets.length;
    offsets.push(length);
    append(`${id} 0 obj\n<< ${body}`);
    if (stream) {
      append(` /Length ${stream.length} >>\nstream\n`);
      append(stream);
      append("\nendstream");
    } else append(" >>");
    append("\nendobj\n");
  }
  append("%PDF-1.7\n");
  object("/Type /Catalog /Pages 2 0 R");
  object("/Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 600 800]");
  object("/Type /Page /Parent 2 0 R /Resources << >> /Contents 5 0 R");
  object("/Type /Page /Parent 2 0 R /Resources << /XObject << /Photo 7 0 R >> >> /Contents 6 0 R");
  object("", "0.1 0.25 0.8 rg 40 540 520 200 re f\n0.85 0.2 0.1 rg 40 100 280 380 re f\n");
  object("", "q 600 0 0 600 0 100 cm /Photo Do Q\n");
  object("/Type /XObject /Subtype /Image /Width 2048 /Height 2048 /ColorSpace /DeviceRGB /BitsPerComponent 8",
    Buffer.alloc(2048 * 2048 * 3, Buffer.from([36, 90, 153])));
  const xref = length;
  append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) append(String(offset).padStart(10, "0") + " 00000 n \n");
  append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

async function bundle(disableStream) {
  const resolveDir = fileURLToPath(new URL("../src/app/components/", import.meta.url));
  const source = readFileSync(new URL("../src/app/components/document-attachment-card.tsx", import.meta.url), "utf8");
  const options = /(pdfjs\.getDocument\(\{[^}]*?disableAutoFetch:\s*true)(?:,\s*disableStream:\s*true)?(?=\s*,?\s*\}\))/g;
  assert.equal([...source.matchAll(options)].length, 1, "Locate the production thumbnail request");
  const contents = source.replace(options, disableStream ? "$1, disableStream: true" : "$1") +
    "\nexport { buildThumbnail as probe };";
  const { outputFiles } = await build({
    stdin: { resolveDir, contents: 'import { probe } from "./document-attachment-card.tsx"; globalThis.buildThumbnail = probe;' },
    bundle: true, format: "iife", target: "es2022", platform: "browser", minify: true, write: false,
    plugins: [{
      name: "pdf-thumbnail-only",
      setup(api) {
        api.onLoad({ filter: /document-attachment-card\.tsx$/ }, () => ({ loader: "tsx", contents, resolveDir }));
        api.onResolve({ filter: /^(react|@\/app\/components\/attachment-preview-dialog)$/ },
          ({ path }) => ({ path, external: true, sideEffects: false }));
      },
    }],
  });
  return outputFiles[0].text;
}

const scripts = { baseline: await bundle(false), candidate: await bundle(true) };
assert.notEqual(scripts.baseline, scripts.candidate);
const pdf = makePdf();
const assets = new Map(["pdf", "pdf.worker"].map(name => [
  "/api/pdfjs/" + name + ".mjs",
  readFileSync(new URL(`../node_modules/pdfjs-dist/legacy/build/${name}.min.mjs`, import.meta.url)),
]));
const transfers = new Map();
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  response.setHeader("Cache-Control", "no-store");
  if (url.pathname === "/") {
    response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><link rel=icon href=data:,>");
    return;
  }
  if (assets.has(url.pathname)) {
    response.writeHead(200, { "Content-Type": "text/javascript" }).end(assets.get(url.pathname));
    return;
  }
  const requests = transfers.get(url.searchParams.get("sample"));
  if (url.pathname !== "/book.pdf" || !requests) return response.writeHead(404).end();
  const range = parseRangeHeader(values.fallback ? null : request.headers.range ?? null, pdf.length);
  if (range.kind === "unsatisfiable") {
    return response.writeHead(416, { "Content-Range": "bytes */" + pdf.length }).end();
  }
  const partial = range.kind === "range";
  const { start, end } = partial ? range.range : { start: 0, end: pdf.length - 1 };
  const row = { status: partial ? 206 : 200, start, end, bytes: 0 };
  requests.push(row);
  response.on("error", () => response.destroy());
  response.on("close", () => { row.complete = response.writableFinished; });
  response.writeHead(row.status, {
    "Accept-Ranges": values.fallback ? "none" : "bytes", "Content-Type": "application/pdf", "Content-Length": end - start + 1,
    ...(partial ? { "Content-Range": `bytes ${start}-${end}/${pdf.length}` } : {}),
  });
  // Count successful HTTP body writes, including the prefix of a cancelled
  // full response. Keep at most one 64 KiB write outstanding per request.
  let position = start;
  function send() {
    if (response.destroyed) return;
    const chunk = pdf.subarray(position, Math.min(end + 1, position + 65536));
    response.write(chunk, error => {
      if (error) return;
      row.bytes += chunk.length;
      position += chunk.length;
      if (position > end) response.end();
      else setImmediate(send);
    });
  }
  send();
});

async function render(href) {
  const start = performance.now();
  const result = await globalThis.buildThumbnail({ kind: "pdf", name: "book.pdf", href });
  const ms = performance.now() - start;
  if (result.kind !== "image") throw new Error("Missing thumbnail");
  const image = new Image();
  image.src = result.src;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  let red = 0, blue = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] - pixels[i + 2] > 100) red++;
    if (pixels[i + 2] - pixels[i] > 100) blue++;
  }
  if (canvas.width !== 280 || red < 1000 || blue < 1000) throw new Error("Unexpected or blank thumbnail");
  const hash = await crypto.subtle.digest("SHA-256", pixels);
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  return { ms, digest };
}

async function sample(browser, origin, version, pair) {
  const page = await browser.newPage();
  const key = version + "-" + pair;
  const requests = [];
  transfers.set(key, requests);
  let worker = false, fake = false, result;
  page.on("worker", () => { worker = true; });
  page.on("console", msg => { if (/fake worker/i.test(msg.text())) fake = true; });
  try {
    await page.goto(origin);
    await page.addScriptTag({ content: scripts[version] });
    result = await page.evaluate(render, origin + "/book.pdf?sample=" + key);
    assert.ok(worker && !fake, "Expected a real PDF.js worker");
  } finally { await page.context().close(); }
  // Production destroys the worker asynchronously. Wait for close events so
  // a cancellation cannot get attributed to the next half of the pair.
  for (let i = 0; i < 100 && requests.some(r => r.complete == null); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(requests.length && requests.every(r => r.complete != null));
  if (values.fallback) {
    assert.ok(requests.length === 1 && requests[0].status === 200 && requests[0].bytes === pdf.length);
  } else if (version === "candidate") assert.ok(requests.some(r => r.status === 206 && r.bytes), "No byte ranges");
  transfers.delete(key);
  return { pair, version, ...result, bytes: requests.reduce((sum, r) => sum + r.bytes, 0), requests };
}

async function run(origin) {
  const { chromium } = await import("playwright");
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(existsSync);
  const browser = await chromium.launch({ headless: true, executablePath });
  const results = [];
  try {
    let digest;
    for (let pair = 1; pair <= runs; pair++) {
      const versions = Object.keys(scripts);
      for (const version of pair % 2 ? versions : versions.reverse()) {
        const row = await sample(browser, origin, version, pair);
        digest ??= row.digest;
        assert.equal(row.digest, digest, "Thumbnail pixels changed");
        results.push(row);
      }
    }
    const medians = Object.keys(scripts).map(version => {
      const rows = results.filter(r => r.version === version);
      const median = field => {
        const numbers = rows.map(r => r[field]).sort((a, b) => a - b);
        return (numbers[Math.floor((runs - 1) / 2)] + numbers[Math.floor(runs / 2)]) / 2;
      };
      return { version, medianPdfBodyBytesSent: median("bytes"), medianFirstThumbnailMs: median("ms") };
    });
    console.log(JSON.stringify({ browser: browser.version(), pdfBytes: pdf.length, fallback: Boolean(values.fallback), identicalPixels: true, medians, results }, null, 2));
  } finally { await browser.close(); }
}

server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
try {
  if (values.check) {
    for (const script of Object.values(scripts)) {
      const realm = {};
      runInNewContext(script, realm);
      assert.equal(typeof realm.buildThumbnail, "function");
    }
    const { PDFDocument } = await import("@cantoo/pdf-lib");
    assert.equal((await PDFDocument.load(pdf)).getPageCount(), 2);
    transfers.set("check", []);
    for (const start of [0, pdf.length - 65536]) {
      const end = start + 65535;
      const response = await fetch(origin + "/book.pdf?sample=check", { headers: { Range: `bytes=${start}-${end}` } });
      assert.equal(response.status, values.fallback ? 200 : 206);
      assert.equal(response.headers.get("content-range"), values.fallback ? null : `bytes ${start}-${end}/${pdf.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), values.fallback ? pdf : pdf.subarray(start, end + 1));
    }
    console.log("Verified both bundles, the two-page PDF and HTTP responses.");
  } else await run(origin);
} finally {
  server.close();
  server.closeAllConnections();
}
