import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";
import { PdfSaveQueue, PdfSaveSession } from "../src/lib/pdf-save-client.ts";

// Execute the actual viewer's replacement, undo and teardown callbacks. A
// destroyed task can still have an already-queued fulfillment or rejection.
const file = "../src/app/gardens/[clusterSlug]/pdf/[slug]/pdf-viewer-client.tsx";
const source = fs.readFileSync(new URL(file, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hooks = source.slice(source.indexOf("  const loadOutline ="), source.indexOf("  useEffect(() => {\n    serverUndoRef.current"));
const cleanup = source.match(/document.addEventListener\("keyup", onKeyUp, \{ capture: true \}\);\s+return (\(\) => \{[\s\S]*?^    \});/m)?.[1];
assert.ok(cleanup);
const { code } = transformSync(`
  let cancelled = false, optionalWork = null;
  ${hooks}
  const unmount = ${cleanup};
`, { loader:"ts" });

function fixture() {
  const ref = current => ({ current });
  const nop = () => {};
  const tasks = [], installed = [], errors = [], outlines = [];
  const captured = Promise.withResolvers(), undo = Promise.withResolvers();
  let saves = 0, history = 1;
  function getDocument() {
    const task = { ...Promise.withResolvers(), destroyed:0, async destroy() { this.destroyed++; } };
    task.doc = {
      annotationStorage:{}, numPages:4, getOutline:async () => ["current"],
      destroy:() => task.destroy(),
    };
    tasks.push(task);
    return task;
  }
  const viewer = { currentPageNumber:2, setDocument(doc) { if (doc) installed.push(doc); }, cleanup:nop };
  const saveSessionRef = ref(null);
  const scope = {
    pdfjsRef:ref({ getDocument }), pdfViewerRef:ref(viewer), pdfDocumentRef:ref({ annotationStorage:{}, destroy:async () => {} }),
    linkServiceRef:ref({ setDocument:nop }), findControllerRef:ref({ setDocument:nop }), eventBusRef:ref(null),
    pendingReloadRef:ref(null), saveSessionRef, restorePageRef:ref(null), restoredPageRef:ref(true),
    finishedPageState:ref(3),
    outlineChangedRef:ref(false), setOutlineLoading:nop, setCollapsedOutlineKeys:nop,
    setOutline:items => outlines.push(items), collectCollapsibleKeys:() => [],
    wireDocument() {
      saveSessionRef.current = { save:() => saves++, whenCaptured:() => captured.promise, queue:{ snapshot:{ state:"saved" } } };
    },
    useCallback:fn => fn, setSaveState:nop, setPageNumber:nop, setPageCount:nop, clearScheduledSave:nop,
    setError:message => { if (message) errors.push(message); }, readOnly:false,
    viewerLifetime:new AbortController(), disposeFind:null, window:{ clearTimeout:nop }, optionalFallback:null,
    firstPage:{ end:nop }, requestedPage:{ end:nop }, resizeObserver:{ disconnect:nop }, pointerSaveTimers:new Set(),
    document:{ removeEventListener:nop }, onKeyUp:nop, onPointerUp:nop, viewerElement:null,
    workerBlobUrl:null, loadingTask:null, pdfDocument:null,
    historyUrl:"/history", historyState:"ready", serverHistoryCount:1,
    saveEditedPdfToServer:async () => true, fetch:() => undo.promise,
    setServerHistoryCount:change => { history = change(history); }, setLastSavedAt:nop,
  };
  const api = new Function(...Object.keys(scope), code + "\nreturn {reloadFromBytes, serverUndo, unmount};")(...Object.values(scope));
  return { ...scope, ...api, captured, undo, installed, tasks, errors, outlines, saves:() => saves, history:() => history };
}

test("unmount cancels unpublished documents and suppresses both late completion paths", async () => {
  for (const reject of [false, true]) {
    const f = fixture();
    const pending = f.reloadFromBytes(new Uint8Array([1]));
    const [task] = f.tasks;
    if (reject) task.reject(Error("late")); else task.resolve(task.doc);
    f.unmount();
    assert.equal(f.viewerLifetime.signal.aborted, true);
    assert.equal(f.finishedPageState.current, undefined);
    assert.equal(task.destroyed, 1);
    assert.equal(await pending, false);
    assert.equal(f.pdfDocumentRef.current, null);
    assert.deepEqual(f.installed, []);
    assert.deepEqual(f.errors, []);
    assert.equal(f.saves(), 0);
  }
});

test("only the newest reload publishes and its worker survives until edits are captured", async () => {
  const f = fixture();
  const older = f.reloadFromBytes(new Uint8Array([1]));
  const newer = f.reloadFromBytes(new Uint8Array([2]));
  const [a,b] = f.tasks;
  assert.equal(a.destroyed, 1);
  b.resolve(b.doc);
  assert.equal(await newer, true);
  a.resolve(a.doc);
  assert.equal(await older, false);
  assert.deepEqual(f.installed, [b.doc]);
  assert.equal(f.pdfDocumentRef.current, b.doc);
  f.unmount();
  assert.equal(f.saves(), 1);
  assert.equal(b.destroyed, 0);
  f.captured.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.destroyed, 1);
  assert.equal(b.destroyed, 1);
});

test("unmount releases a captured worker while a failed upload stays retryable", async () => {
  const f = fixture();
  const bytes = Promise.withResolvers();
  let destroyed = 0, offline = true;
  const queue = new PdfSaveQueue("/pdf", "Reader", async () => {
    if (offline) throw new Error("Offline");
    return new Response("{}");
  });
  const doc = f.pdfDocumentRef.current;
  doc.annotationStorage.serializable = { hash:"clean" };
  doc.saveDocument = () => bytes.promise;
  doc.destroy = async () => { destroyed++; };
  f.saveSessionRef.current = new PdfSaveSession(doc, queue);
  doc.annotationStorage.serializable.hash = "edited";
  f.unmount();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(destroyed, 0);
  bytes.resolve(new Uint8Array([5]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queue.snapshot.state, "error");
  assert.equal(destroyed, 1);
  assert.deepEqual([...(await queue.pendingBytes())], [5]);
  offline = false;
  assert.equal(await queue.flush(), true);
  assert.equal(destroyed, 1);
});

test("failed replacement ends its worker and reports only the current failure", async () => {
  const f = fixture();
  const pending = f.reloadFromBytes(new Uint8Array([1]));
  f.tasks[0].reject(Error("broken document"));
  assert.equal(await pending, false);
  f.unmount();
  assert.equal(f.tasks[0].destroyed, 1);
  assert.deepEqual(f.errors, ["broken document"]);
});

test("a late outline cannot replace the next document's entries", async () => {
  const f = fixture();
  const outline = Promise.withResolvers();
  const first = f.reloadFromBytes(new Uint8Array([1]));
  const [a] = f.tasks;
  a.doc.getOutline = () => outline.promise;
  a.resolve(a.doc);
  await Promise.resolve();
  const second = f.reloadFromBytes(new Uint8Array([2]));
  f.tasks[1].resolve(f.tasks[1].doc);
  assert.equal(await second, true);
  outline.resolve(["old"]);
  assert.equal(await first, false);
  assert.deepEqual(f.outlines, [["current"]]);
});

test("undo bytes that arrive after a document change cannot replace the next PDF", async () => {
  const f = fixture();
  const pending = f.serverUndo();
  await Promise.resolve();
  const current = f.pdfDocumentRef.current = { name:"new" };
  f.undo.resolve(new Response(new Uint8Array([1])));
  await pending;
  assert.equal(f.tasks.length, 0);
  assert.equal(f.pdfDocumentRef.current, current);
  assert.equal(f.history(), 1);
});

test("history reflects a successful server undo even if the viewer fails to reopen", async () => {
  for (const failed of [false, true]) {
    const f = fixture();
    const pending = f.serverUndo();
    f.undo.resolve(new Response(new Uint8Array([1])));
    await new Promise(resolve => setImmediate(resolve));
    const [task] = f.tasks;
    if (failed) task.reject(Error("unreadable"));
    else task.resolve(task.doc);
    await pending;
    assert.equal(f.history(), 0);
    assert.deepEqual(f.errors, failed ? ["unreadable"] : []);
    assert.equal(task.destroyed, failed ? 1 : 0);
    assert.equal(f.pdfDocumentRef.current, failed ? null : task.doc);
  }
});

test("edits that arrive during undo keep their worker through serialization and retry", async () => {
  for (const state of ["dirty", "saving", "error"]) {
    const f = fixture();
    const original = f.pdfDocumentRef.current;
    let destroyed = 0;
    original.destroy = async () => { destroyed++; };
    f.wireDocument();
    const pending = f.serverUndo();
    await Promise.resolve();
    const session = f.saveSessionRef.current;
    if (state === "dirty") session.dirty = true;
    else session.queue.snapshot.state = state;
    f.undo.resolve(new Response(new Uint8Array([1])));
    await pending;
    assert.equal(f.history(), 0);
    assert.equal(f.pdfDocumentRef.current, original);
    assert.equal(f.saves(), state === "dirty" ? 1 : 0);
    assert.equal(f.tasks.length, 0);
    f.unmount();
    assert.equal(destroyed, 0);
    f.captured.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(destroyed, 1);
  }
});

