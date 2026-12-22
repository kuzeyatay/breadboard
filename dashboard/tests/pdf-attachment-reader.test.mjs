import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { readPdfAttachment, hasReadablePdfText } from "../src/lib/pdf-attachment-reader.ts";
import { writeDocumentBlob, removeDocumentBlob } from "../src/lib/conversations/document-blob-store.ts";
import { storeDocumentText, readStoredDocumentText } from "../src/lib/conversations/document-reading-store.ts";
import { hydrateDocumentAttachments } from "../src/lib/document-attachments-server.ts";

async function fixture() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText("Electric fields act on charges throughout space.", { x: 20, y: 500, font });
  pdf.addPage().drawRectangle({ width: 120, height: 100 });
  return pdf.save();
}

test("mixed PDFs keep text pages and automatically OCR scanned pages once", async () => {
  const calls = [];
  const result = await readPdfAttachment(await fixture(), { transcribe: async (url, page) => {
    assert.match(url, /^data:image\/png;base64,/);
    calls.push(page);
    return "Handwritten notes about electric current and magnetic fields.";
  } });
  assert.deepEqual(calls, [2]);
  assert.deepEqual(result.ocrPages, [2]);
  assert.match(result.text, /\[\[Page 1\]\][\s\S]*Electric fields/);
  assert.match(result.text, /\[\[Page 2\]\][\s\S]*Handwritten notes/);
});

test("page markers and scanner branding never count as extracted content", () => {
  assert.equal(hasReadablePdfText("[[Page 1]]\n[[Page 2]]\n[[Page 3]]"), false);
  assert.equal(hasReadablePdfText("Scanned with CamScanner https://camscanner.com"), false);
});

test("short text and empty pages avoid OCR while a drawing with a typed caption is still read", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Lab 4");
  pdf.addPage();
  const diagram = pdf.addPage();
  diagram.drawText("Lab 4");
  diagram.drawRectangle({ width: 100, height: 100 });
  const result = await readPdfAttachment(await pdf.save(), {
    transcribe: async (_url, page) => {
      assert.equal(page, 3);
      return "Lab 4 diagram";
    },
  });
  assert.deepEqual(result.ocrPages, [3]);
  assert.equal(result.text, "[[Page 1]]\nLab 4\n\n[[Page 2]]\n[Blank page]\n\n[[Page 3]]\nLab 4 diagram");
});

test("scanned pages overlap within a fixed limit and always return in page order", { timeout: 15_000 }, async () => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 5; i++) pdf.addPage([600, 160]).drawRectangle({ width: 120, height: 100 });
  const firstBatch = Promise.withResolvers();
  let active = 0, peak = 0;
  const result = await readPdfAttachment(await pdf.save(), {
    transcribe: async (_url, page) => {
      peak = Math.max(peak, ++active);
      if (active === 3) firstBatch.resolve();
      await firstBatch.promise;
      if (page === 1) await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      return `Scan ${page}`;
    },
  });
  assert.equal(peak, 3);
  assert.deepEqual(result.ocrPages, [1, 2, 3, 4, 5]);
  assert.equal(result.text, result.ocrPages.map(page => `[[Page ${page}]]\nScan ${page}`).join("\n\n"));
});

test("an exact late page survives an incomplete book preview and cannot masquerade as a full reading", async () => {
  const { pdfReadingCovers, pdfReadingPages } = await import("../src/lib/pdf-preparation.ts");
  const doc = await PDFDocument.create();
  for (let i=0;i<5;i++) doc.addPage();
  const reading = await readPdfAttachment(await doc.save(), {
    currentPage: 5, ocrPages: [], pageReadings: {
      1: "large ".repeat(185_000), 2: "large ".repeat(185_000), 3: "Other", 5: "The last equation is q = C v."
    }
  });
  assert.match(reading.warning, /text limit/);
  assert.equal(pdfReadingPages(reading.text)[5], "The last equation is q = C v.");
  assert.equal(pdfReadingCovers(reading.text, { wholeDocument: false, page: 5 }), true);
  assert.equal(pdfReadingCovers(reading.text, { wholeDocument: false, viewPage: 4 }), false);
  assert.equal(pdfReadingCovers(reading.text, { wholeDocument: true }), false);
});

test("a screenshot-backed 65-page scan needs no OCR and retains honest page coverage", async () => {
  const pdf = await PDFDocument.create();
  for (let page = 1; page <= 65; page++) pdf.addPage();
  const result = await readPdfAttachment(await pdf.save(), {
    ocrPages: [], transcribe: async () => { assert.fail("A screenshot-backed question must not wait for OCR"); },
  });
  assert.equal(result.pages, 65);
  assert.deepEqual(result.ocrPages, []);
  assert.match(result.text, /\[\[Page 39\]\][\s\S]*has not been transcribed/);
  assert.match(result.warning, /do not treat this preview as a complete reading/);
});

test("page context limits OCR without dropping embedded text elsewhere", async () => {
  const calls = [];
  const bytes = await fixture();
  const result = await readPdfAttachment(bytes, { ocrPages: [2], transcribe: async (_url, page) => {
    calls.push(page); return "The handwritten page explains current and its direction.";
  } });
  assert.deepEqual(calls, [2]);
  assert.match(result.text, /Electric fields/);
  assert.match(result.text, /handwritten page/);
  assert.equal(result.warning, "");
  await assert.rejects(readPdfAttachment(await fixture(), { ocrPages: [3] }), /outside this document/);
});

test("OCR failure stops before a tool-search loop or a filename-only prompt", async () => {
  let calls = 0;
  await assert.rejects(readPdfAttachment(await fixture(), { transcribe: async () => {
    calls++; throw new Error("reader unavailable");
  } }), /Could not read PDF page 2.*reader unavailable/);
  assert.equal(calls, 1);
  await assert.rejects(readPdfAttachment(await fixture(), { signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("the extracted reading survives retries, is owner scoped and is removed with the upload", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-reading-test-"));
  try {
    const blob = await writeDocumentBlob({ userId: 1, format: "pdf", body: new Blob([await fixture()]).stream(), root });
    const owner = { userId: 1, blobId: blob.blobId, root };
    storeDocumentText(owner, "The complete scanned notes.");
    assert.equal(readStoredDocumentText(owner), "The complete scanned notes.");
    assert.equal(readStoredDocumentText({ ...owner, userId: 2 }), null);
    removeDocumentBlob(owner);
    assert.equal(fs.existsSync(`${blob.path}.reading.json`), false);
    assert.equal(readStoredDocumentText(owner), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a pointer-only PDF retry restores its saved reading before dispatch", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-retry-test-"));
  const previous = process.env.BREADBOARD_CHAT_DOCUMENT_DIR;
  process.env.BREADBOARD_CHAT_DOCUMENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.BREADBOARD_CHAT_DOCUMENT_DIR;
    else process.env.BREADBOARD_CHAT_DOCUMENT_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const blob = await writeDocumentBlob({ userId: 1, format: "pdf", body: new Blob([await fixture()]).stream() });
  const text = "[[Page 1]]\nElectric fields act on charges throughout space.\n\n[[Page 2]]\nThe original handwritten notes explain current.";
  storeDocumentText({ userId: 1, blobId: blob.blobId }, text);
  const pointer = { type: "document", name: "scan.pdf", format: "pdf", blobId: blob.blobId, text: "" };
  const [retry] = await hydrateDocumentAttachments(1, [pointer]);
  assert.equal(retry.text, text);
  assert.equal(pointer.text, "", "hydration must not mutate the persisted pointer");
  await assert.rejects(hydrateDocumentAttachments(2, [pointer]), error => error.status === 404 && error.code === "document_unavailable");
});
