import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { PDFDocument } from "@cantoo/pdf-lib";
import AdmZip from "adm-zip";
import sharp from "sharp";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-zip-ingest-"));
const contentPath = path.join(root, "quartz", "content");
const previousDb = globalThis.db;
const environment = {
  ANYDOC_ENABLED: "0",
  BREADBOARD_DATA_DIR: root,
  BREADBOARD_LEARN_SOURCE_ROOT: path.resolve(import.meta.dirname, "../src"),
  QUARTZ_CONTENT_PATH: contentPath,
  QUARTZ_AUTO_PUBLISH: "0",
  VLM_OCR_AUTO_START: "0",
  VLM_OCR_BASE_URL: "http://ocr.invalid/v1",
  VLM_OCR_CONCURRENCY: "1",
  VLM_OCR_ENABLED: "1",
  VLM_OCR_RUNTIME_MANAGED: "0",
  VLM_OCR_MAX_PAGES: "0",
  VLM_OCR_PAGE_IMAGE_WIDTH: "480",
};
const previous = Object.keys(environment).map((name) => [name, process.env[name]]);
Object.assign(process.env, environment);
after(() => {
  if (globalThis.db !== previousDb && globalThis.db?.open) {
    globalThis.db.close();
    delete globalThis.db;
  }
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

await import("../scripts/learn-worker-import-hook.mjs");
const { runIngest } = await import("../src/lib/runtime-v2/ingest-executor.ts");
const { createKnowledgeWriteTransaction, scanClusterKnowledge } = await import("../src/lib/knowledge.ts");

function fixture(t, slug, entries) {
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(entries)) zip.addFile(name, Buffer.from(data));
  const bytes = zip.toBuffer();
  const garden = path.join(contentPath, slug);
  fs.mkdirSync(garden, { recursive: true });
  const transaction = createKnowledgeWriteTransaction(contentPath, slug, root);
  t.after(() => transaction.rollback());
  const filename = "Course.zip";
  const ingest = (options = {}) => runIngest({
    request: new Request("http://localhost/runtime-v2/ingest"),
    file: {
      name: filename, type: "application/zip", size: bytes.length,
      async readBuffer() { return bytes; },
      async text() { assert.fail("ZIP is binary"); },
    },
    contentPath, normalizedClusterSlug: slug, filename, ext: "zip", nameWithoutExt: "Course",
    source: "upload", model: "test", isHandwriting: false, parseWithVlm: false,
    parseWithAnydoc: false, vlmTask: "doc_parse", generateMap: false,
    createdFilePaths: [], createdMarkdownPaths: [], knowledgeWriteTransaction: transaction,
    emit() {}, ...options,
  });
  const sources = () => scanClusterKnowledge(contentPath, slug, { migrateSources: false })
    .nodes.filter((node) => node.type === "source-document");
  return { bytes, garden, ingest, sources, transaction };
}

function scanImage() {
  return sharp({ create: { width: 64, height: 64, channels: 3, background: "blue" } }).png().toBuffer();
}

test("one ZIP source retains the archive and indexes nested PDFs, ordered slides and text", async (t) => {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Electric fields exert forces on charges.", { x: 20, y: 500 });
  const deck = new AdmZip();
  for (const [n, text] of [[10, "Tenth slide"], [2, "Second slide"]]) {
    deck.addFile(`ppt/slides/slide${n}.xml`, Buffer.from(
      `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`,
    ));
  }
  const { bytes, ingest, sources, transaction } = fixture(t, "mixed", {
    "Week 1/Notes.PDF": await pdf.save(), "Week 2/Lecture.PPTX": deck.toBuffer(),
    "Week 1/Readme.md": "Practice questions", "Week 2/Readme.md": "Lab manual",
    "extra.bin": "Unsupported content",
  });
  const result = await ingest();
  assert.equal(result.success, true);
  assert.equal(result.mapGenerated, false);
  const notes = sources();
  assert.equal(notes.length, 1);
  const [note] = notes;
  assert.equal(note.relPath, result.sourceRelPath);
  assert.equal(note.sourceFile, "Course.zip");
  assert.match(note.content, /Week 1\/Notes\.PDF[\s\S]*Electric fields exert forces/);
  assert.match(note.content, /Week 2\/Lecture\.PPTX[\s\S]*Second slide[\s\S]*Tenth slide/);
  assert.match(note.content, /Week 1\/Readme\.md[\s\S]*Practice questions/);
  assert.match(note.content, /Week 2\/Readme\.md[\s\S]*Lab manual/);
  assert.doesNotMatch(note.content, /Unsupported content/);
  const archive = note.content.match(/\]\((\/mixed\/assets\/[^)]+\.zip)\)/)?.[1];
  assert.ok(archive, "the note links to the original archive");
  const asset = path.join(contentPath, archive);
  assert.deepEqual(fs.readFileSync(asset), bytes);
  const duplicate = await ingest();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.sourceRelPath, result.sourceRelPath);
  transaction.rollback();
  assert.equal(fs.existsSync(asset), false);
});

test("an unreadable ZIP member names the skipped file and preserves readable siblings", async (t) => {
  const { ingest, sources } = fixture(t, "partial", {
    "broken.pptx": "Invalid presentation", "good.txt": "Readable sibling",
  });
  const result = await ingest();
  assert.equal(result.success, true);
  assert.match(result.screenshotWarning, /broken\.pptx/);
  assert.match(sources()[0].content, /Readable sibling/);
});

test("the learning map receives slide order, speaker notes and PDF page locations from a single ZIP", async (t) => {
  const deck = new AdmZip();
  deck.addFile("ppt/presentation.xml", Buffer.from(
    '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
  ));
  deck.addFile("ppt/_rels/presentation.xml.rels", Buffer.from(
    '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>',
  ));
  deck.addFile("ppt/slides/slide1.xml", Buffer.from("<p:sld><a:p><a:t>Conclusion</a:t></a:p></p:sld>"));
  deck.addFile("ppt/slides/slide2.xml", Buffer.from(
    '<p:sld><a:tableStyleId>formatting-id</a:tableStyleId><a:p><a:t xml:space="preserve">Electric </a:t><a:t>fields</a:t></a:p></p:sld>',
  ));
  deck.addFile("ppt/notesSlides/notesSlide2.xml", Buffer.from("<p:notes><a:t>Discuss induction</a:t></p:notes>"));
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("The potential gradient determines the field.");
  const { ingest, sources } = fixture(t, "mapped", {
    "unit/lecture.pptx": deck.toBuffer(), "unit/reading.pdf": await pdf.save(),
  });
  const messages = [];
  const create = async (input) => {
    messages.push(JSON.stringify(input.messages));
    const content = JSON.stringify({
      documentTitle: "Fields", summary: "A lesson on electric fields.", suggestedTags: ["physics"],
      topics: [{
        title: "Electric fields", explanation: "Fields arise from charges.", keyPoints: ["Induction"],
        locations: ["unit/lecture.pptx / Slide 1"], sourceEvidence: ["Electric fields"], tags: ["physics"],
        relatedTopics: [],
      }], relationships: [],
    });
    return { choices: [{ message: { content } }] };
  };
  const result = await ingest({ generateMap: true, client: { chat: { completions: { create } } } });
  assert.equal(result.mapGenerated, true);
  assert.equal(sources().length, 1);
  assert.doesNotMatch(messages[0], /formatting-id/);
  assert.match(messages[0], /lecture\.pptx \/ Slide 1.*Electric fields.*Discuss induction.*Slide 2.*Conclusion/);
  assert.match(messages[0], /reading\.pdf \/ Page 1.*potential gradient/);
});

test("a ZIP without readable members fails without storing a placeholder note", async (t) => {
  const { ingest, sources } = fixture(t, "empty", { "extra.bin": "Unsupported" });
  await assert.rejects(ingest(), /archive|zip/i);
  assert.deepEqual(sources(), []);
});

test("unsafe paths reject the entire ZIP before any files are imported", async (t) => {
  const { bytes, ingest, sources } = fixture(t, "unsafe", {
    "ok/notes.txt": "Unsafe once renamed", "safe.txt": "Safe sibling",
  });
  // AdmZip normalizes paths on creation. Rename in both headers, keeping lengths equal.
  for (const offset of [bytes.indexOf("ok/notes.txt"), bytes.lastIndexOf("ok/notes.txt")]) {
    bytes.write("../notes.txt", offset);
  }
  await assert.rejects(ingest(), /unsafe|invalid/i);
  assert.deepEqual(sources(), []);
});

test("a ZIP source attributes hidden PowerPoint text to its member path", async (t) => {
  const deck = new AdmZip();
  deck.addFile("ppt/slides/slide1.xml", Buffer.from(
    '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:rPr sz="100"/>' +
    "<a:t>Very small lettering</a:t></a:r></a:p></p:sld>",
  ));
  const { ingest, sources } = fixture(t, "review", { "week/slides.pptx": deck.toBuffer() });
  const result = await ingest();
  assert.equal(result.hiddenContentVerdict, "suspicious");
  assert.match(result.hiddenContentWarning, /week\/slides\.pptx/);
  assert.match(sources()[0].content, /Sub-legible font size/);
});

test("model OCR transcribes an image, image-only slide and scanned PDF in a ZIP", async (t) => {
  const image = await scanImage();
  const pdf = await PDFDocument.create();
  pdf.addPage([100, 100]).drawImage(await pdf.embedPng(image));
  const deck = new AdmZip();
  deck.addFile("ppt/slides/slide1.xml", Buffer.from('<p:sld><a:blip r:embed="img"/></p:sld>'));
  deck.addFile("ppt/slides/_rels/slide1.xml.rels", Buffer.from(
    '<Relationships><Relationship Id="img" Target="../media/page.png"/></Relationships>',
  ));
  deck.addFile("ppt/media/page.png", image);
  const { ingest, sources } = fixture(t, "scans", {
    "scan.png": image, "pages.pdf": await pdf.save(), "slides.pptx": deck.toBuffer(),
  });
  const images = [];
  async function create({ messages }) {
    const url = messages.flatMap((message) => message.content)
      .find((part) => part.type === "image_url")?.image_url.url;
    images.push(url);
    return { choices: [{ message: { content: `Transcribed scan ${images.length}` } }] };
  }
  const client = { chat: { completions: { create } } };
  const result = await ingest({ isHandwriting: true, client });
  assert.equal(result.mapGenerated, false);
  assert.equal(images.length, 3);
  for (const url of images) assert.match(url, /^data:image\/png;base64,/);
  const [note] = sources();
  assert.match(note.content, /scan\.png/);
  assert.match(note.content, /pages\.pdf/);
  assert.match(note.content, /Transcribed scan 1/);
  assert.match(note.content, /Transcribed scan 2/);
  assert.match(note.content, /slides\.pptx \/ Slide 1\s+Transcribed scan 3/);
});

test("ZIP VLM processing keeps page order across PDF rendering batches", async (t) => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 5; i++) pdf.addPage([100, 100]).drawRectangle({ width: 10 + i, height: 15 });
  const { ingest, sources } = fixture(t, "vlm", { "worksheet.pdf": await pdf.save() });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "local-ocr" }] });
    assert.equal(url, "http://ocr.invalid/v1/chat/completions");
    const [image] = JSON.parse(init.body).messages[0].content;
    assert.match(image.image_url.url, /^data:image\/png;base64,/);
    const delta = { content: `Worksheet answer ${++requests}` };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
  });
  const result = await ingest({ parseWithVlm: true });
  assert.equal(requests, 5);
  assert.equal(result.screenshotWarning, undefined);
  const [note] = sources();
  assert.deepEqual(note.content.match(/Worksheet answer \d/g), [
    "Worksheet answer 1", "Worksheet answer 2", "Worksheet answer 3", "Worksheet answer 4", "Worksheet answer 5",
  ]);
});

test("re-uploading a legacy ZIP fills the existing source without replacing its summary or lessons", async (t) => {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("The electric potential changes with distance.", { x: 20, y: 500 });
  const { garden, ingest, sources } = fixture(t, "legacy", { "lecture.pdf": await pdf.save() });
  fs.mkdirSync(path.join(garden, "sources"));
  fs.mkdirSync(path.join(garden, "learning"));
  const lesson = path.join(garden, "learning", "lesson-one.md");
  const originalLesson = '---\nknowledge_type: "learning-page"\n---\nExisting lesson.\n';
  fs.writeFileSync(lesson, originalLesson);
  fs.writeFileSync(path.join(garden, "sources", "original-slug.md"), `---
title: "Original course title"
source_type: "zip"
source_file: "Course.zip"
knowledge_type: "source-document"
generated_by: "chatmock"
flag_color: "green"
learning_pages: ["lesson-one"]
---

## Summary

Summary with my edits.

## Concept coverage

- [[learning/lesson-one]]

## Source material

(No readable text files found in archive)
`);
  const result = await ingest();
  assert.equal(result.slug, "original-slug");
  const notes = sources();
  assert.equal(notes.length, 1);
  const [note] = notes;
  assert.equal(note.title, "Original course title");
  assert.equal(note.flagColor, "green");
  assert.match(note.content, /Summary with my edits/);
  assert.match(note.content, /learning\/lesson-one/);
  assert.match(note.content, /electric potential changes/);
  assert.doesNotMatch(note.content, /No readable text files found in archive/);
  assert.equal(fs.readFileSync(lesson, "utf8"), originalLesson);
});

test("adding OCR to the same ZIP updates its one source without repeating existing text", async (t) => {
  const { ingest, sources } = fixture(t, "upgrade", {
    "readme.md": "Practice questions", "scan.png": await scanImage(),
  });
  const first = await ingest();
  assert.match(first.screenshotWarning, /scan\.png.*OCR/);
  assert.equal(sources()[0].extractionWarning, "Uploaded without OCR or visual figure extraction.");
  const create = async () => ({ choices: [{ message: { content: "Handwritten solution" } }] });
  const next = await ingest({ isHandwriting: true, client: { chat: { completions: { create } } } });
  assert.notEqual(next.duplicate, true);
  assert.equal(next.sourceRelPath, first.sourceRelPath);
  const notes = sources();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].extractionWarning, "Visual figure extraction was skipped.");
  assert.match(notes[0].content, /Handwritten solution/);
  assert.equal(notes[0].content.match(/Practice questions/g)?.length, 1);
});

test("upgrading a mixed legacy ZIP replaces only untouched generated material", async (t) => {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Review the circuit diagram.");
  for (const edited of [false, true]) {
    const { garden, ingest, sources } = fixture(t, edited ? "edited" : "untouched", {
      "guide.txt": "Problem set", "sheet.pdf": await pdf.save(),
    });
    fs.mkdirSync(path.join(garden, "sources"));
    const old = '---\nsource_type: "zip"\nsource_file: "Course.zip"\nknowledge_type: "source-document"\n---\n' +
      "\n## Source material\n\n=== guide.txt ===\nProblem set\n";
    fs.writeFileSync(path.join(garden, "sources", "original.md"), old + (edited ? "My own notes.\n" : ""));
    const result = await ingest();
    assert.equal(result.slug, "original");
    const [note] = sources();
    assert.match(note.content, /Review the circuit diagram/);
    if (edited) assert.match(note.content, /My own notes/);
    else assert.equal(note.content.match(/Problem set/g)?.length, 1);
    assert.equal((await ingest()).duplicate, true);
  }
});

test("cancelling while reading members leaves no ZIP note or original behind", async (t) => {
  const { garden, ingest, sources } = fixture(t, "cancel", { "one.txt": "First", "two.txt": "Second" });
  const controller = new AbortController();
  const request = new Request("http://localhost/runtime-v2/ingest", { signal: controller.signal });
  await assert.rejects(ingest({
    request,
    emit(step) { if (step.startsWith("Reading ZIP file")) controller.abort(); },
  }), { name: "AbortError" });
  assert.deepEqual(sources(), []);
  assert.equal(fs.existsSync(path.join(garden, "assets")), false);
});
