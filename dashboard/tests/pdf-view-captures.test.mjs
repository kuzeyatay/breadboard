import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import Database from "better-sqlite3";

async function load(file) {
  const result = await build({ entryPoints: [path.resolve(import.meta.dirname, "../src/lib", file)], bundle: true,
    platform: "node", format: "cjs", packages: "external", write: false });
  const module = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  return module.exports;
}
const captures = await load("conversations/pdf-view-captures.ts");
const attachments = await load("chat-attachments.ts");

const png = (seed) => `data:image/png;base64,${Buffer.alloc(300_000, seed).toString("base64")}`;
const PHOTO = "data:image/png;base64,iVBORw0KGgo=";
const pdfTurn = (dataUrl) => ({
  attachmentNames: ["PDF reading context.txt", "book.pdf", "Current PDF view — pages 12, 13.png", "photo.png"],
  attachments: [
    { type: "file", name: "PDF reading context.txt", context: "pdf" },
    { type: "document", name: "book.pdf", blobId: "doc_1", format: "pdf", context: "pdf" },
    { type: "image", name: "Current PDF view — pages 12, 13.png", dataUrl, context: "pdf" },
    { type: "image", name: "photo.png", dataUrl: PHOTO },
  ],
});
function database() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, metadata TEXT)");
  return db;
}

test("a PDF screenshot is stored once, outside the row, and hydrates back exactly", () => {
  const db = database(), screenshot = png(1);
  const written = captures.externalizePdfViewCaptures(db, pdfTurn(screenshot));
  const stored = written.attachments[2];
  assert.equal(stored.dataUrl, "");
  assert.match(stored.pdfViewCapture, /^[0-9a-f]{64}$/);
  // The user's own image is untouched.
  assert.equal(written.attachments[3].dataUrl, PHOTO);
  // Question and reply carry the same metadata: one stored copy.
  captures.externalizePdfViewCaptures(db, pdfTurn(screenshot));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_pdf_view_captures").get().n, 1);
  const serialized = JSON.stringify(written);
  assert.ok(serialized.length < 450_000, "the row no longer holds the screenshot");
  const hydrated = JSON.parse(captures.hydratePdfViewCaptureMetadata(db, serialized));
  assert.deepEqual(hydrated, pdfTurn(screenshot));
});

test("the normalizer keeps a pointer-only screenshot so later uploads keep their index", () => {
  const db = database();
  const written = captures.externalizePdfViewCaptures(db, pdfTurn(png(2)));
  const before = attachments.normalizeChatMessageAttachments(pdfTurn(png(2)).attachments);
  const after = attachments.normalizeChatMessageAttachments(written.attachments);
  assert.deepEqual(after.map((item) => item.name), before.map((item) => item.name));
  const screenshot = after.find((item) => item.context === "pdf" && item.type === "image");
  assert.equal(screenshot.pdfViewCapture, written.attachments[2].pdfViewCapture);
  assert.equal(screenshot.dataUrl, "");
  const parsed = captures.hydratePdfViewCaptureAttachments(db, written.attachments);
  assert.equal(parsed[2].dataUrl, png(2));
});

test("the migration moves existing inline screenshots without losing or overwriting anything", () => {
  const db = database();
  const original = JSON.stringify(pdfTurn(png(3)));
  const nonCanonical = JSON.stringify(pdfTurn(`${png(4)}\n`));
  db.prepare("INSERT INTO conversation_messages(id, metadata) VALUES (?, ?)").run(1, original);
  db.prepare("INSERT INTO conversation_messages(id, metadata) VALUES (?, ?)").run(2, JSON.stringify({ attachments: [] }));
  db.prepare("INSERT INTO conversation_messages(id, metadata) VALUES (?, ?)").run(3, nonCanonical);
  db.prepare("INSERT INTO conversation_messages(id, metadata) VALUES (?, ?)").run(4, null);
  // A yield after every check still finishes across slices.
  let budget = 0, result;
  for (let pass = 0; pass < 50 && !result?.complete; pass++) {
    result = captures.migratePdfViewCaptures(db, () => budget++ % 3 === 2);
  }
  assert.equal(result.complete, true);
  const row = (id) => db.prepare("SELECT metadata FROM conversation_messages WHERE id = ?").get(id).metadata;
  assert.ok(row(1).length < original.length / 2);
  assert.equal(captures.hydratePdfViewCaptureMetadata(db, row(1)), original);
  // A capture that would not round-trip byte-for-byte stays inline.
  assert.equal(row(3), nonCanonical);
  assert.equal(captures.migratePdfViewCaptures(db, () => false).moved, 0);
});

test("a row changed while the migration ran is left alone", () => {
  const db = database();
  db.prepare("INSERT INTO conversation_messages(id, metadata) VALUES (1, ?)").run(JSON.stringify(pdfTurn(png(5))));
  const swap = db.prepare;
  let raced = false;
  db.prepare = function (sql) {
    const statement = swap.call(db, sql);
    if (!sql.startsWith("UPDATE conversation_messages")) return statement;
    return { run: (...args) => {
      if (!raced) { raced = true; swap.call(db, "UPDATE conversation_messages SET metadata = 'edited' WHERE id = 1").run(); }
      return statement.run(...args);
    } };
  };
  assert.equal(captures.migratePdfViewCaptures(db, () => false).moved, 0);
  db.prepare = swap;
  assert.equal(db.prepare("SELECT metadata FROM conversation_messages WHERE id = 1").get().metadata, "edited");
});
