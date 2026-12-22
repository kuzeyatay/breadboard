import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PDFDocument } from "@cantoo/pdf-lib";
import AdmZip from "adm-zip";
import sharp from "sharp";
import { documentExtractionWarning } from "../src/lib/document-extraction.ts";

test("the warning names only the missing or incomplete passes", () => {
  const warning = (ocr, figures) => documentExtractionWarning({
    source_type: "pdf", parse_mode: "vlm", ocr_status: ocr, figure_extraction_status: figures,
  }, "");
  assert.equal(warning("complete", "complete"), undefined);
  assert.equal(warning("skipped", "complete"), "OCR was skipped.");
  assert.equal(warning("complete", "skipped"), "Visual figure extraction was skipped.");
  assert.equal(warning("incomplete", "skipped"), "OCR was incomplete. Visual figure extraction was skipped.");
  assert.equal(warning("incomplete", "incomplete"), "OCR and visual figure extraction were incomplete.");
});

test("older uploads distinguish figure embeds from page snapshots and PDF previews", () => {
  const pdf = { source_type: "pdf", source_images: ["/assets/page-1.png"] };
  const snapshot = "## Source snapshots\n\n![Page 1](/assets/page-1.png)";
  const model = { ...pdf, extraction_method: "chatmock-vision-ocr" };
  assert.match(documentExtractionWarning(pdf, snapshot), /OCR or visual figure extraction/);
  assert.match(documentExtractionWarning(model, snapshot), /^No record of visual figure extraction/);
  assert.equal(documentExtractionWarning(model, "### Figures\n\n![Graph](/assets/plot.png)"), undefined);
  assert.equal(documentExtractionWarning({ ...pdf, parse_mode: "vlm+anydoc" }, snapshot), undefined);
  assert.equal(documentExtractionWarning({ source_type: "png", extraction_method: "hunyuan-ocr-gguf" }, ""), undefined);
  assert.match(documentExtractionWarning({ ...pdf, parse_mode: "anydoc" },
    "## Figures\n\n### Page 1\n\n![Graph](/assets/plot.png)"), /^No record of OCR for/);
  assert.equal(documentExtractionWarning({ source_type: "pptx", source_pdf: "preview.pdf" }, ""), undefined);
  const deck = { generated_by: "chatmock", source_type: "pptx", source_pdf: "preview.pdf" };
  assert.match(documentExtractionWarning(deck, ""), /^No record of visual figure extraction/);
  assert.equal(documentExtractionWarning({ ...deck, parse_mode: "anydoc" }, ""), undefined);
  assert.equal(documentExtractionWarning({ source_type: "zip" }, "## notes.txt\n\nHello"), undefined);
  assert.equal(documentExtractionWarning({ source_type: "txt" }, ""), undefined);
});

test("the Garden listing remembers skipped passes, empty figure scans and failed crops", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-warning-"));
  const contentPath = path.join(root, "content");
  const env = {
    ANYDOC_ENABLED: "0", BREADBOARD_DATA_DIR: root, QUARTZ_CONTENT_PATH: contentPath,
    BREADBOARD_LEARN_SOURCE_ROOT: path.resolve(import.meta.dirname, "../src"), QUARTZ_AUTO_PUBLISH: "0",
    VLM_OCR_AUTO_START: "0", VLM_OCR_ENABLED: "1", VLM_OCR_RUNTIME_MANAGED: "0",
    VLM_OCR_BASE_URL: "http://ocr.invalid/v1",
  };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  let db;
  t.after(() => {
    db?.close();
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await import("../scripts/learn-worker-import-hook.mjs");
  const { runIngest } = await import("../src/lib/runtime-v2/ingest-executor.ts");
  const { scanClusterListingCooperatively } = await import("../src/lib/knowledge.ts");
  db = (await import("../src/lib/db.ts")).default;
  let text = "One page of text.";
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "local-ocr" }] });
    assert.equal(url, "http://ocr.invalid/v1/chat/completions");
    const chunk = { choices: [{ delta: { content: text } }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  async function upload(nameWithoutExt, ext, bytes, parseWithVlm) {
    fs.mkdirSync(path.join(contentPath, nameWithoutExt), { recursive: true });
    const filename = nameWithoutExt + "." + ext;
    const result = await runIngest({
      request: new Request("http://localhost/runtime-v2/ingest"),
      file: { name: filename, type: ext === "jpg" ? "image/jpeg" : "application/" + ext,
        size: bytes.length, async readBuffer() { return bytes; } },
      contentPath, normalizedClusterSlug: nameWithoutExt, filename, ext, nameWithoutExt,
      source: "upload", model: "test", isHandwriting: false, parseWithVlm,
      parseWithAnydoc: false, vlmTask: "doc_parse", generateMap: false,
      createdFilePaths: [], createdMarkdownPaths: [], emit() {},
    });
    const { knowledge } = await scanClusterListingCooperatively(contentPath, nameWithoutExt);
    return knowledge.nodes.find(node => node.relPath === result.sourceRelPath).extractionWarning;
  }
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Embedded text");
  assert.equal(await upload("plain", "pdf", Buffer.from(await pdf.save()), false),
    "Uploaded without OCR or visual figure extraction.");
  const doc = new AdmZip();
  doc.addFile("word/document.xml", Buffer.from("<w:document><w:t>Heading</w:t></w:document>"));
  assert.equal(await upload("text-only", "docx", doc.toBuffer(), false), "Visual figure extraction was skipped.");
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "blue" } }).jpeg().toBuffer();
  assert.equal(await upload("no-figures", "jpg", jpeg, true), undefined);
  // The cropper needs PNG pixels. A JPEG with a detected box keeps its OCR.
  text += "\n\n(147,90),(925,415)";
  assert.equal(await upload("failed-crop", "jpg", jpeg, true), "Visual figure extraction was incomplete.");
});
