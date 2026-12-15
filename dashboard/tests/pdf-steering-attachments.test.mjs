import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { attachmentOnlyMessageText, chatMessageAttachments, visibleChatMessageAttachments } from "../src/lib/chat-attachments.ts";
import { pdfViewContext } from "../src/lib/pdf-assistant.ts";
import { recoverPdfView, reusablePdfTurnAttachments } from "../src/lib/pdf-sent-view.ts";
import { resolveGardenPdfAttachments, withGardenPdfView } from "../src/lib/garden-pdf-view.ts";

const file = { type: "document", format: "pdf", blobId: "doc_" + "b".repeat(32), name: "Guide.pdf", text: "Uploaded" };
const reader = { ...file, blobId: "doc_" + "a".repeat(32), context: "pdf" };
const marker = pdfViewContext({ title: "Guide.pdf", pageCount: 20, pageNumber: 8, pages: [8], text: "Original page" });
const image = { type: "image", name: "Current PDF view — pages 8.png", context: "pdf", dataUrl: "data:image/png;base64,cGl4ZWxz" };
const saved = chatMessageAttachments([marker, reader, image, file]);

// Run the actual PDF send, queue and steer callbacks without any live session.
function handlers(path, names, context) {
  const tree = ts.createSourceFile(path, readFileSync(new URL("../src/app/" + path, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const parts = [];
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) parts.push(node.getText(tree));
    if (ts.isJsxAttribute(node) && names.includes(node.name.text)) {
      parts.push(`globalThis.${node.name.text} = ${node.initializer.expression.getText(tree)};`);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.equal(parts.length, names.length);
  return vm.runInNewContext(ts.transpileModule(parts.join("\n") + "\nglobalThis", {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
}

test("a same-named user PDF survives steering, retry and queued dispatch while another draft uploads", async () => {
  const attachments = reusablePdfTurnAttachments(saved);
  const visible = visibleChatMessageAttachments(chatMessageAttachments(attachments));
  assert.deepEqual(visible.attachments.map(item => item.blobId), [file.blobId]);
  const calls = [];
  const noop = () => {};
  const fail = () => assert.fail("The new draft must survive dispatch");
  const dispatch = async (text, optimistic, prepare) => {
    assert.equal(text, "Attached: Guide.pdf");
    assert.equal(optimistic.length, 2);
    assert.equal(optimistic[0].pdfPage.pageNumber, 8);
    assert.equal(optimistic[1].blobId, file.blobId);
    calls.push(await prepare(new AbortController().signal));
    return true;
  };
  const api = handlers("components/pdf-assistant.tsx", ["sentContext", "steer", "send", "onSendQueued"], {
    AbortSignal, sentViews: new WeakMap(), recoverPdfView, attachmentOnlyMessageText,
    session: {
      steer: (text, optimistic, selection, id, prepare) => dispatch(text, optimistic, prepare),
      send: (text, options) => { options.onTurnStarted(); return dispatch(text, options.attachments, options.prepareAttachments); },
    },
    prepareContext: async (text, page, view) => {
      assert.equal(page, 8);
      assert.equal((await view).snapshot.attachment.dataUrl, image.dataUrl);
      return [marker, reader, image];
    },
    pdfDocumentRef: { current: {} }, pageNumberRef: { current: 15 },
    busy: false, loading: false, preparingRef: { current: false }, pendingAttachmentsRef: { current: 1 },
    sendGenerationRef: { current: 0 }, mountedRef: { current: true }, intelligence: {},
    chatAttachments: [], setPreparing: noop, setPreparationLabel: noop, setError: noop,
    setInput: fail, setChatAttachments: fail, setComposerSelection: fail,
  });
  await api.steer("", attachments, undefined, "request-1");
  await api.onSendQueued("", attachments);
  api.session.send = async (_question, options) => {
    assert.equal(options.queued, true);
    throw new Error("The chat did not start the queued turn.");
  };
  await assert.rejects(api.onSendQueued("", attachments), /did not start/, "the queue must retain a message refused before start");
  assert.equal(calls.length, 2);
  for (const files of calls) assert.deepEqual(Array.from(files, item => item.blobId), [undefined, reader.blobId, undefined, file.blobId]);
});

test("Quartz restores the queued PDF page and the passage without replacing uploads", async () => {
  const selection = { requestId: "r1", highlightId: "h1", text: "Theorem", mode: "chat", pageSlug: "chapter" };
  let queued;
  const api = handlers("garden/garden-assistant.tsx", ["onQueueSteer"], {
    textSelection: { clearComposerSelection() {} }, selectedTextContext: selection,
    setSelectedTextContext: value => assert.equal(value, null), steerOnSend: true,
    pdfView: null, withGardenPdfView, queueFollowUp: (...args) => { queued = args; },
  });
  api.onQueueSteer("Why?", [file]);
  assert.equal(queued[1][0].blobId, file.blobId);
  assert.equal(queued[2].quote, selection.text);
  assert.equal(queued[2].sourcePageSlug, selection.pageSlug);
  const view = { title: "Guide.pdf", pageCount: 20, pageNumber: 12, containerRef: { current: {} },
    pdfDocumentRef: { current: { getPage: async n => ({ getTextContent: async () => ({ items: [{ str: "page " + n }] }) }) } } };
  const restored = await resolveGardenPdfAttachments(structuredClone(reusablePdfTurnAttachments(saved)), view);
  assert.equal(restored[0].pdfPage.pageNumber, 8);
  assert.match(restored[0].text, /page 8/);
  assert.equal(restored[1].dataUrl, image.dataUrl);
  assert.equal(restored[2].blobId, file.blobId);
});
