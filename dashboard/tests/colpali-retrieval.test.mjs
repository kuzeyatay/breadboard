// ColPali page retrieval, and — mostly — everything it must not break.
//
// The interesting behaviour of this feature is not the retrieval. It is that
// retrieval runs for *every* attachment, on every question, and therefore has
// as many ways to be absent as to work: no service, no index, an index still
// being written, an index from a different checkpoint, a format with no page
// renderer. Each of those must leave the turn exactly as Breadboard built it
// before ColPali existed — the whole document, inlined. A regression here is
// silent and looks like a model that suddenly cannot find things in a file it
// was given.
//
// The service itself is covered by colpali-service/tests. Nothing here loads a
// model or expects a sidecar to be running.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { finished } from "node:stream/promises";
import { createHash } from "node:crypto";
import PDFDocument from "pdfkit";

import { splitTextByPage, retrieveDocumentAttachments } from "../src/lib/colpali/retrieval.ts";
import { indexIsUsable, readIndexStatus, writeIndexStatus } from "../src/lib/colpali/index-status.ts";
import { colpaliMode, colpaliTopK } from "../src/lib/colpali/config.ts";
import { colpaliHealth, colpaliIndex, colpaliSearch } from "../src/lib/colpali/service.ts";
import { indexDocument, pageCacheDirectory } from "../src/lib/colpali/indexer.ts";
import { documentBlobPath } from "../src/lib/conversations/document-blob-store.ts";

const MODEL = "vidore/colSmol-500M";

function documentAttachment(overrides = {}) {
  return {
    type: "document",
    name: "supply.pdf",
    blobId: "doc_0123456789abcdef0123456789abcdef",
    format: "pdf",
    text: "[[Page 1]]\nfirst\n\n[[Page 2]]\nsecond",
    ...overrides,
  };
}

/** An environment with no service behind it, which is the default everywhere. */
function offlineEnv(extra = {}) {
  return {
    COLPALI_SERVICE_SECRET: "test-secret",
    // Port 1 is privileged and unbound: connecting fails immediately rather
    // than hanging the test for the client's timeout.
    COLPALI_SERVICE_URL: "http://127.0.0.1:1",
    ...extra,
  };
}

// ── Splitting an extracted document back into its pages ──────────────

test("a PDF's page markers and a deck's slide headings both split", () => {
  const pdf = splitTextByPage("[[Page 1]]\nalpha\n\n[[Page 2]]\nbeta\n\n[[Page 3]]\ngamma");
  assert.equal(pdf.length, 3);
  assert.deepEqual(
    pdf.map((slice) => slice.pageNumber),
    [1, 2, 3],
  );
  assert.match(pdf[1].text, /beta/);
  // The marker rides along with its page, so a retrieved page still says which
  // page it is once it reaches the model out of order.
  assert.match(pdf[1].text, /\[\[Page 2\]\]/);

  const deck = splitTextByPage("## Slide 1: Title\nalpha\n\n## Slide 2\nbeta");
  assert.equal(deck.length, 2);
  assert.deepEqual(
    deck.map((slice) => slice.pageNumber),
    [1, 2],
  );
});

test("a document with no page boundaries is not split at all", () => {
  // A .docx has no pages until something paginates it, and inventing
  // boundaries would attribute text to a page it is not on.
  assert.equal(splitTextByPage("# Agreement\n\nA clause. Another clause."), null);
  assert.equal(splitTextByPage(""), null);
});

// ── The fallbacks, which are the point ───────────────────────────────

test("with ColPali turned off, attachments pass through untouched", async () => {
  const attachments = [documentAttachment()];
  const out = await retrieveDocumentAttachments(1, attachments, "where is the chart", {
    COLPALI_MODE: "disabled",
  });
  assert.deepEqual(out, attachments);
});

test("a question with no words retrieves nothing and changes nothing", async () => {
  const attachments = [documentAttachment()];
  assert.deepEqual(await retrieveDocumentAttachments(1, attachments, "   ", offlineEnv()), attachments);
});

test("a turn with no document attachment never calls the service", async () => {
  const attachments = [
    { type: "image", name: "shot.png", dataUrl: "data:image/png;base64,AAAA" },
    { type: "text", name: "notes.txt", text: "hello" },
  ];
  assert.deepEqual(
    await retrieveDocumentAttachments(1, attachments, "what is this", offlineEnv()),
    attachments,
  );
});

test("a document whose blob is not this user's is left alone", async () => {
  // findDocumentBlob answers null, and the attachment must survive that rather
  // than being dropped from the turn.
  const attachments = [documentAttachment()];
  const out = await retrieveDocumentAttachments(987654, attachments, "anything", offlineEnv());
  assert.deepEqual(out, attachments);
});

// ── The index status sidecar ─────────────────────────────────────────

test("only a ready index written by the running checkpoint is usable", () => {
  const ready = { state: "ready", pages: 12, modelId: MODEL, truncated: false, detail: "", updatedAt: "" };
  assert.equal(indexIsUsable(ready, MODEL), true);

  // Every other state means "inline the whole document".
  for (const state of ["pending", "failed", "unsupported"]) {
    assert.equal(indexIsUsable({ ...ready, state }, MODEL), false, `${state} must not retrieve`);
  }
  assert.equal(indexIsUsable(null, MODEL), false);
  assert.equal(indexIsUsable({ ...ready, pages: 0 }, MODEL), false);
  // Two checkpoints embed into different spaces. Scoring across them returns
  // numbers, which is worse than returning nothing.
  assert.equal(indexIsUsable({ ...ready, modelId: "vidore/colqwen2-v1.0" }, MODEL), false);
});

test("the status sidecar round-trips and ignores anything malformed", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "colpali-status-"));
  try {
    const blob = path.join(directory, "doc_0123456789abcdef0123456789abcdef.pdf");
    fs.writeFileSync(blob, "not really a pdf");
    assert.equal(readIndexStatus(blob), null);

    writeIndexStatus(blob, { state: "ready", pages: 9, modelId: MODEL, truncated: true, detail: "" });
    const status = readIndexStatus(blob);
    assert.equal(status.state, "ready");
    assert.equal(status.pages, 9);
    assert.equal(status.truncated, true);
    assert.ok(status.updatedAt, "a status records when it was written");

    // The sidecar sits beside the blob, so deleting the document's directory
    // takes it — there is no table to fall out of step with the file.
    assert.ok(fs.existsSync(path.join(directory, "doc_0123456789abcdef0123456789abcdef.colpali.json")));

    fs.writeFileSync(
      path.join(directory, "doc_0123456789abcdef0123456789abcdef.colpali.json"),
      "{\"state\":\"whatever\"}",
    );
    assert.equal(readIndexStatus(blob), null, "an unknown state is not a state");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ── The client answers rather than throwing ──────────────────────────

test("a service that is not running is reported, not raised", async () => {
  const health = await colpaliHealth(offlineEnv());
  assert.equal(health.status, "unreachable");
  assert.match(health.detail, /not running|answered/);

  const found = await colpaliSearch("doc_0123456789abcdef0123456789abcdef", "anything", offlineEnv());
  assert.equal(found.ok, false);
  assert.equal(found.pages.length, 0);
  assert.equal(found.reason, "unreachable");
});

test("turning ColPali off short-circuits the client entirely", async () => {
  const health = await colpaliHealth({ COLPALI_MODE: "disabled" });
  assert.equal(health.status, "unreachable");
  assert.equal(colpaliMode({ COLPALI_MODE: "disabled" }), "disabled");
  assert.equal(colpaliMode({}), "auto");
});

test("cached pages are uploaded on demand with the exact JSON content length", async (t) => {
  const documentId = "doc_" + "1".repeat(32);
  const read = [];
  const pages = [1, 2, 3].map(pageNumber => ({
    pageNumber,
    sizeBytes: pageNumber,
    async readBase64() {
      read.push(pageNumber);
      return Buffer.alloc(pageNumber, pageNumber).toString("base64");
    },
  }));
  let wire;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(read, []);
    assert.ok(init.body instanceof ReadableStream);
    const body = await new Response(init.body).text();
    wire = { body, length: Number(new Headers(init.headers).get("content-length")) };
    return Response.json({ pages: 3, dimensions: 8, modelId: MODEL, truncated: false });
  });
  assert.equal((await colpaliIndex(documentId, pages, offlineEnv())).ok, true);
  assert.equal(wire.length, Buffer.byteLength(wire.body));
  assert.deepEqual(JSON.parse(wire.body), { documentId, pages: pages.map(({ pageNumber }) => ({
    pageNumber, imageBase64: Buffer.alloc(pageNumber, pageNumber).toString("base64"),
  })) });
  assert.deepEqual(read, [1, 2, 3]);
});

test("a PDF is cached in page order and retried without rewriting its rendered pages", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "colpali-pdf-cache-"));
  const previous = process.env.BREADBOARD_CHAT_DOCUMENT_DIR;
  process.env.BREADBOARD_CHAT_DOCUMENT_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.BREADBOARD_CHAT_DOCUMENT_DIR;
    else process.env.BREADBOARD_CHAT_DOCUMENT_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const blobId = "doc_" + "2".repeat(32);
  const input = { userId: 1, blobId, format: "pdf", env: offlineEnv() };
  const blobPath = documentBlobPath(input);
  const pdf = new PDFDocument({ autoFirstPage: false, size: [240, 180] });
  const output = fs.createWriteStream(blobPath);
  pdf.pipe(output);
  for (let i = 1; i <= 5; i++) pdf.addPage().rect(i * 5, 10, 80, 60).fill("blue");
  pdf.end();
  await finished(output);

  const attempts = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = await new Response(init.body).text();
    assert.equal(Buffer.byteLength(body), Number(new Headers(init.headers).get("content-length")));
    const payload = JSON.parse(body);
    attempts.push(payload);
    return attempts.length === 1 ? Response.json({ error: "busy" }, { status: 503 }) :
      Response.json({ pages: payload.pages.length, modelId: MODEL, dimensions: 8, truncated: false });
  });
  await indexDocument({ ...input, blobPath });
  assert.equal(readIndexStatus(blobPath)?.detail, "busy");
  assert.deepEqual(attempts[0].pages.map(p => p.pageNumber), [1, 2, 3, 4, 5]);
  assert.ok(attempts[0].pages.every(p => Buffer.from(p.imageBase64, "base64").subarray(1, 4).toString() === "PNG"));
  const manifest = path.join(pageCacheDirectory(blobPath), "manifest.json");
  fs.utimesSync(manifest, 1000000000, 1000000000);
  const stamp = fs.statSync(manifest).mtimeMs;
  await indexDocument({ ...input, blobPath });
  assert.equal(readIndexStatus(blobPath)?.state, "ready");
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(fs.statSync(manifest).mtimeMs, stamp);
});

test("deleting an attachment during indexing or while queued leaves it unindexed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "colpali-delete-"));
  const previous = process.env.BREADBOARD_CHAT_DOCUMENT_DIR;
  process.env.BREADBOARD_CHAT_DOCUMENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.BREADBOARD_CHAT_DOCUMENT_DIR;
    else process.env.BREADBOARD_CHAT_DOCUMENT_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const inputs = ["3", "4"].map(digit => {
    const input = { userId: 1, blobId: "doc_" + digit.repeat(32), format: "pdf", env: offlineEnv() };
    const blobPath = documentBlobPath(input);
    fs.writeFileSync(blobPath, "cached fixture");
    const cache = pageCacheDirectory(blobPath);
    fs.mkdirSync(cache);
    const bytes = Buffer.from([1]);
    fs.writeFileSync(path.join(cache, "page-1.png"), bytes);
    fs.writeFileSync(path.join(cache, "manifest.json"), JSON.stringify({
      protocolVersion: 1, pages: [{ pageNumber: 1, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
    }));
    return { ...input, blobPath };
  });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([init.method, new URL(url).pathname]);
    if (init.method === "DELETE") return Response.json({ deleted: true });
    await new Response(init.body).arrayBuffer();
    started.resolve();
    await resume.promise;
    return Response.json({ pages: 1, dimensions: 8, modelId: MODEL, truncated: false });
  });
  const first = indexDocument(inputs[0]);
  await started.promise;
  const duplicate = indexDocument(inputs[0]);
  const queued = indexDocument(inputs[1]);
  let queuedStatus;
  try {
    await new Promise(resolve => setImmediate(resolve));
    queuedStatus = readIndexStatus(inputs[1].blobPath);
    for (const { blobPath } of inputs) {
      fs.unlinkSync(blobPath);
      fs.rmSync(pageCacheDirectory(blobPath), { recursive: true, force: true });
      fs.rmSync(blobPath.replace(/\.pdf$/u, ".colpali.json"), { force: true });
    }
  } finally { resume.resolve(); }
  await Promise.all([first, duplicate, queued]);
  assert.equal(queuedStatus, null);
  assert.deepEqual(calls, [["POST", "/index"], ["DELETE", "/index/" + inputs[0].blobId]]);
  assert.ok(inputs.every(({ blobPath }) => readIndexStatus(blobPath) === null));
});

// ── Configuration ────────────────────────────────────────────────────

test("the page budget is what makes retrieval safe for a short document", () => {
  // A document with fewer pages than k has all of its pages retrieved, so a
  // two-page contract still arrives whole. Nothing special-cases it — this is
  // just what top-k does when k exceeds the page count.
  const k = colpaliTopK({});
  assert.ok(k >= 4, "a budget below four pages would start losing short documents");
  assert.equal(colpaliTopK({ BREADBOARD_COLPALI_TOP_K: "12" }), 12);
  assert.equal(colpaliTopK({ BREADBOARD_COLPALI_TOP_K: "0" }), k, "a nonsense budget falls back");
  assert.equal(colpaliTopK({ BREADBOARD_COLPALI_TOP_K: "nope" }), k);
});

// ── The seam every entry point has to keep ───────────────────────────

test("retrieved page images are appended, never interleaved with the user's files", () => {
  // `attachmentOrderManifest` numbers attachments so "the third screenshot"
  // resolves to the third thing the *person* attached. Page images inserted
  // inline would renumber them, and the model would answer about the wrong
  // file with total confidence. The guarantee lives in the source: pages are
  // collected separately and concatenated at the end.
  const source = fs.readFileSync(
    new URL("../src/lib/colpali/retrieval.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /return \[\.\.\.rewritten, \.\.\.pageImages\]/);
  assert.match(source, /pageImages\.push\(/);
});

test("a retrieved document says it is partial, so the model cannot claim otherwise", () => {
  // Without the header a model handed three pages of a fifty-page report will
  // answer "the document does not mention X" — confidently, and wrongly.
  const source = fs.readFileSync(
    new URL("../src/lib/colpali/retrieval.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /Showing the \$\{kept\.length\} page/);
  assert.match(source, /most relevant to the question/);
});

// ── Startup wiring ───────────────────────────────────────────────────

test("every way Breadboard starts brings ColPali with it, and none require it", () => {
  const root = new URL("../../", import.meta.url);
  const read = (relative) => fs.readFileSync(new URL(relative, root), "utf8");

  // The dev stack.
  const devAll = read("scripts/dev-all.mjs");
  assert.match(devAll, /start-colpali\.mjs/);
  assert.match(devAll, /const colpaliEnabled = colpaliMode !== "disabled" && existsSync\(colpaliPythonBinary\)/);
  // Never waited on: a readiness gate here would be a gate on `import torch`.
  assert.doesNotMatch(devAll, /waitFor\([^)]*colpali/i);
  // And when the environment was never provisioned the dashboard is told so,
  // rather than being left to discover it one refused connection per question.
  assert.match(devAll, /COLPALI_MODE: colpaliEnabled \? "auto" : "disabled"/);

  // The Windows launcher.
  const startBat = read("start.bat");
  assert.match(startBat, /colpali-venv/);
  assert.match(startBat, /start-colpali\.mjs/);

  // The desktop supervisor.
  const definitions = read("desktop/src/main/service-definitions.ts");
  assert.match(definitions, /id: "colpali"/);
  assert.match(definitions, /required: false/);
  assert.match(definitions, /if \(colpali\) definitions\.push\(colpali\);/);
});

test("a machine that never ran setup is told what to run, not left guessing", () => {
  const devAll = fs.readFileSync(new URL("../../scripts/dev-all.mjs", import.meta.url), "utf8");
  assert.match(devAll, /npm run setup:colpali/);
  // And what it costs them not to: the message has to say what changes, or it
  // is just noise on every start.
  assert.match(devAll, /inlined whole/);
});
