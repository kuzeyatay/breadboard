import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { gardenReads } from "./helpers/garden-reads.mjs";
import { transformSync } from "esbuild";
import { transcriptsToRelease } from "../src/lib/conversations/transcript-cache.ts";
import { MIN_WINDOW_CHAT_ROWS, windowAnchor } from "../src/lib/conversations/garden-chat-window.ts";
import { cacheWeight } from "../src/lib/cache-weight.ts";
import { releaseCanvasPixels } from "../src/app/components/canvas-resource.ts";
import { STAGE_GESTURES } from "../src/app/components/effects/broski/broski-stage.ts";
import { dashboardResourceCounters } from "../scripts/runtime-v2-dashboard-diagnostics.mjs";
import * as interactions from "../src/lib/performance/interaction-trace.ts";
import * as summary from "../src/lib/performance/summary.ts";

// Execute production callbacks with a deterministic clock and no Electron
// profile, account, database, network, GPU or browser required.
function load(path, imports, globals = {}) {
  const source = fs.readFileSync(new URL("../src/" + path, import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), code)(
    name => { assert.ok(name in imports, "Unexpected dependency " + name); return imports[name]; },
    module, module.exports, ...Object.values(globals),
  );
  return module.exports;
}

// Evaluate the actual page adapters without importing Next, PDF.js or the
// database. All dependencies used by these closures are supplied explicitly.
function adapter(path, context) {
  const source = fs.readFileSync(new URL("../src/app/" + path, import.meta.url), "utf8");
  const expression = source.match(/^  useTabLifecycle\(([\s\S]*?^  }(?: : null)?)\);/m)?.[1];
  assert.ok(expression, path);
  const { code } = transformSync("const owner = (" + expression + ");", { loader: "ts" });
  return new Function(...Object.keys(context), code + "\nreturn owner;")(...Object.values(context));
}

test("stalled shared rail and claimed transcript reads release their entries after a header or body timeout", async () => {
  for (const stage of ["headers", "body"]) for (const rail of [true, false]) {
    let calls = 0;
    const reader = gardenReads(async (_url, { signal }) => {
      if (++calls === 1) {
        const stalled = () => new Promise((_, reject) => {
          signal.throwIfAborted();
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return stage === "headers" ? stalled() : { ok: true, json: stalled };
      }
      return { ok: true, json: async () => ({ sessions: [{ id: 8, user_id: 7, isOwn: true, updated_at: "first", messages: [] }] }) };
    }, rail ? null : "8");
    const read = () => rail ? reader.readSummary(new URLSearchParams("summary=1")) : reader.loadChatTranscript(8);
    const pending = read();
    assert.equal(pending, read());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    reader.deadlines[0]();
    if (rail) await assert.rejects(pending, { name: "TimeoutError" });
    else assert.equal(await pending, false);
    assert.ok(await read());
    assert.equal(calls, 2);
    reader.dispose();
  }
});

test("an early Garden read rechecks the live rail, permission and account before installing a transcript", async () => {
  for (const change of ["signout", "other-window", "permission", "revision", "owner"]) {
    let calls = 0, release;
    const reader = gardenReads(async () => {
      const first = ++calls === 1;
      return { ok: true, json: async () => {
        if (first) await new Promise(resolve => { release = resolve; });
        return { sessions: [{ id: 8, isOwn: true, user_id: change === "owner" ? 9 : 7,
          updated_at: first ? "first" : "second", messages: [first ? "stale" : "fresh"] }] };
      } };
    }, "8");
    const pending = reader.loadChatTranscript(8);
    await new Promise(resolve => setImmediate(resolve));
    if (change === "signout") reader.auth.notifyAuthChanged();
    if (change === "other-window") reader.peer.notifyAuthChanged();
    if (change === "permission") reader.rows.current = [];
    if (change === "revision") reader.rows.current[0].updated_at = "second";
    release();
    assert.equal(await pending, change === "revision");
    assert.deepEqual(reader.rows.current[0]?.messages, change === "revision" ? ["fresh"] : undefined);
    assert.equal(calls, ["revision", "owner"].includes(change) ? 2 : 1);
    assert.equal(reader.ports.size, 0);
    reader.dispose();
  }
});

test("known active rows and changed history avoid speculative reads", async () => {
  for (const active of [false, true]) {
    let count = 0;
    const row = { id:8, isOwn:true, active, updated_at:"first", user_id:7 };
    const reader = gardenReads(async () => {
      count++;
      return Response.json({ sessions:[{ ...row, messages:["fresh"] }] });
    }, "8", true, { initialRows:[row], historyEpoch:active ? 0 : 1 });
    await Promise.resolve();
    assert.equal(count, 0);
    assert.equal(await reader.loadChatTranscript(8), true);
    assert.equal(count, 1);
    assert.deepEqual(reader.rows.current[0].messages, ["fresh"]);
    reader.dispose();
  }
});

test("a newly active row cancels an unclaimed body before the authoritative read", async () => {
  let firstSignal;
  const reader = gardenReads(async (_url, { signal }) => {
    if (!firstSignal) {
      firstSignal = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once:true }));
    }
    assert.equal(firstSignal.aborted, true);
    return Response.json({ sessions:[{ id:8, isOwn:true, user_id:7, active:true, updated_at:"now", messages:["live"] }] });
  }, "8", true, { initialRows:[] });
  await Promise.resolve();
  assert.equal(firstSignal.aborted, false);
  reader.rows.current = [{ id:8, isOwn:true, active:true, updated_at:"now" }];
  const pending = reader.loadChatTranscript(8);
  assert.equal(reader.ports.size, 0);
  assert.equal(pending, reader.loadChatTranscript(8));
  assert.equal(await pending, true);
  assert.deepEqual(reader.rows.current[0].messages, ["live"]);
  reader.dispose();
});

test("a failed Garden write stays pinned through cache pressure until the full save succeeds", async () => {
  const source = fs.readFileSync(new URL("../src/app/gardens/[clusterSlug]/workspace-client.tsx", import.meta.url), "utf8");
  const { code } = transformSync([
    source.slice(source.indexOf("  const releaseIdleTranscripts = "), source.indexOf("  // Opening a chat reads its transcript")),
    source.slice(source.indexOf("  async function persistChatSession("), source.indexOf("  function handleNewChat()", source.indexOf("  async function persistChatSession("))),
  ].join("\n"), { loader: "ts" });
  const ref = current => ({ current });
  const rows = ref([{ id: 8, messages: [{ content: "updated" }] }]);
  const failures = ref(new Set());
  let reject = true;
  const context = {
    useCallback: fn => fn, chatSessionsRef: rows, chatSessions: rows.current, clusterName: "fixture",
    loadedTranscriptsRef: ref(new Map([[8, "first"]])), recentTranscriptsRef: ref([8]),
    transcriptLoadsRef: ref(new Map()), activeChatIdRef: ref(9), inlineQuestionRunsRef: ref(new Map()),
    streamingChatIdsRef: ref(new Set()), inFlightChatMessagesRef: ref(new Map()), failedChatWritesRef: failures,
    chatPersistenceVersionsRef: ref(new Map()), chatPersistenceChainsRef: ref(new Map()), NO_MESSAGES: [],
    cacheBoundsEnabled: true, cacheWeight, transcriptsToRelease, hasRunningExternalAgent: () => false,
    chatSaveFailureLabel: () => "failed", addToast: () => {}, preserveInlineQuestionMessages: items => items,
    setChatSessions: change => { rows.current = change(rows.current); },
    saveGardenChatSession: async () => { if (reject) throw Error("offline"); },
  };
  const page = new Function(...Object.keys(context), code + "\nreturn {persistChatSession, releaseIdleTranscripts};")(...Object.values(context));
  const write = () => page.persistChatSession(8, rows.current[0].messages);
  assert.equal(await write(), false);
  assert.equal(failures.current.has(8), true);
  page.releaseIdleTranscripts(0);
  assert.equal(rows.current[0].messages.length, 1);
  reject = false;
  assert.equal(await write(), true);
  assert.equal(failures.current.size, 0);
  page.releaseIdleTranscripts(0);
  assert.equal(rows.current[0].messages.length, 0);
});

test("Settings restores its section offset, and a control change prevents unloading", () => {
  const f = fixture();
  let top = -20, moved = 0;
  f.window.scrollBy = options => { moved += options.top; };
  const sections = { current: { children: [
    { getBoundingClientRect: () => ({ top: -50, bottom: -30 }) },
    { getBoundingClientRect: () => ({ top, bottom: 80 }) },
  ] } };
  const page = adapter("profile/profile-client.tsx", { ...f.globals, sections, clapActionUserId: "7" });
  const dispose = f.lifecycle.installTabLifecycle(() => page);
  const api = f.window.__breadboardTabLifecycle;
  assert.equal(api.canDiscard(), true);
  const record = api.snapshot();
  assert.equal(record.anchor, "1");
  top = 100;
  assert.equal(api.restore(record), true);
  assert.equal(moved, 120);
  f.window.dispatchEvent(new Event("change"));
  assert.equal(api.canDiscard(), false);
  assert.equal(api.snapshot(), null);
  dispose();
});

test("Garden restores the selected row while drafts, saves, active jobs and stale rows veto snapshots", () => {
  const ref = current => ({ current });
  const scroller = {
    scrollHeight: 1000, scrollTop: 300, clientHeight: 200, getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () => [{ dataset: { index: "2" }, getBoundingClientRect: () => ({ top: 50, bottom: 150 }) }],
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 350 - scroller.scrollTop }) }),
  };
  const context = {
    viewerUserId: 7, gardenId: 6, transcriptScrollRef: ref(scroller), chatWindowEnabled: false, windowEligible: false,
    transcriptVirtual: { activeRef: ref(true), getRowStart: () => 226 }, // 24px of list padding is outside the estimate
    activeChat: { id: 8, isOwn: true, user_id: 7, updated_at: "2026-07-14 08:42:22" }, activeChatId: 8, isOwner: true,
    activeChatIdRef: ref(8), temporaryChat: false, linkedChatId: null, location: { href: "http://fixture.invalid/?chat=8" },
    loadedTranscriptsRef: ref(new Map([[8, "2026-07-14 08:42:22"]])), viewPublicChats: false,
    chatContentLoading: false, transcriptLoadFailed: null, activeServerChatKey: "", canStopGardenChat: false,
    steerableTurnActive: false, pendingSteers: [], queuedFollowUpsHeader: null, messages: [], agentActivity: {},
    savingResponseBranchRef: ref(false),
    failedChatWritesRef: ref(new Set()), streamingChatIdsRef: ref(new Set()), transcriptLoadsRef: ref(new Map()),
    extractingAttachments: false, attachmentDistillStatus: null,
    regeneratingIndex: null, chatPersistenceChainsRef: ref(new Map()), deletingChatIds: ref(new Set()),
    archivingChatIds: ref(new Set()), inFlightChatMessagesRef: ref(new Map()), stoppingGardenChatsRef: ref(new Set()),
    pendingNotificationReplyRef: ref(null), inlineQuestionRunsRef: ref(new Map()), input: "", chatAttachments: [],
    composerSelection: null, draftMessages: null, pendingNewChatRef: ref(false), learnTabActive: false,
    learnOperationActive: false, learnPanelOpen: false, gardenSettingsOpen: false, productPanel: null, sidePanel: null,
    isGenerating: false, isSavingNote: false, isUploading: false, uploadFiles: [], isForking: false, creatingFolder: false,
    movingSlug: null, showNewNote: false, linkDialogOpen: false, mediaDialogOpen: false, savingLink: false,
    savingFlagSlug: null, linkImportTasks: [], highlightsSettled: () => true,
    document: { querySelector: () => null, querySelectorAll: () => [] }, transcriptRows: [1,2,3], textareaRef: ref(null),
    scrollToMessage: index => { assert.equal(index, 2); },
  };
  const create = overrides => adapter("gardens/[clusterSlug]/workspace-client.tsx", { ...context, ...overrides });
  const rows = Array.from({ length: 64 }, (_, i) => ({ message: { id: "msg_" + (i + 1), content: "private" } }));
  const long = { chatWindowEnabled: true, clusterVisibility: "private", transcriptRows: rows,
    messages: rows.map(r => r.message), MIN_WINDOW_CHAT_ROWS, windowAnchor };
  const anchored = create(long).snapshot();
  assert.equal(anchored.anchor, "2.msg_3");
  assert(!JSON.stringify(anchored).includes("private"));
  assert.equal(create(long).restore({ ...anchored, anchor: "2.msg_8" }), false);
  assert.equal(create({ ...long, messages: [...long.messages, {}] }).snapshot().anchor, "2");
  assert.equal(create({ ...long, clusterVisibility: "public" }).snapshot().anchor, "2");
  const empty = { activeChat: null, activeChatId: null, transcriptScrollRef: ref(null) };
  assert.equal(create(empty).snapshot(), null);
  assert.equal(create(empty).canDiscard(), true, "an empty Garden needs no scroll anchor");
  for (const work of [{ input: "draft" }, { activeServerChatKey: "9" }, { isUploading: true },
    { failedChatWritesRef: ref(new Set([9])) }, { chatPersistenceChainsRef: ref(new Map([[9, true]])) },
    { transcriptLoadsRef: ref(new Map([[9, true]])) }, { pendingNewChatRef: ref(true) }]) {
    assert.equal(create({ ...empty, ...work }).canDiscard(), false);
  }
  const record = create().snapshot();
  assert.equal(record.thread, "8");
  assert.equal(record.offset, -50);
  scroller.scrollTop = 0;
  assert.equal(create().restore(record), true);
  assert.equal(scroller.scrollTop, 300);
  assert.equal(create({ transcriptScrollRef: ref({ ...scroller, querySelector: () => null }) }).restore(record), false);
  const unmeasured = create({
    transcriptVirtual: { getRowStart: () => null }, scrollToMessage: () => assert.fail("changed scroll before measuring the target"),
  });
  assert.equal(unmeasured.restore(record), false);
  for (const unsafe of [{ input: "draft" }, { activeServerChatKey: "1" }, { learnTabActive: true },
    { activeChat: { ...context.activeChat, user_id: 9 } }, { failedChatWritesRef: ref(new Set([9])) },
    { streamingChatIdsRef: ref(new Set([9])) }, { transcriptLoadsRef: ref(new Map([[8, true]])) },
    { extractingAttachments: true }, { attachmentDistillStatus: "pending" },
    { loadedTranscriptsRef: ref(new Map([[8, "old"]])) }, { chatPersistenceChainsRef: ref(new Map([[8, true]])) }]) {
    assert.equal(create(unsafe).snapshot(), null);
  }
});

test("the Garden read hint aborts on account changes and ignores responses after full history wins", async () => {
  for (const reason of ["already-loaded", "full", "account", "success"]) {
    let response, authChanged, published, request, listeners = 0;
    const loaded = new Map();
    const owner = adapter("gardens/[clusterSlug]/workspace-client.tsx", {
      viewerUserId: 7, gardenId: 6, initialChatId: "8", windowEligible: true,
      location: { href: "http://fixture.invalid/?chat=8" }, clusterSlug: "garden",
      loadedTranscriptsRef: { current: loaded }, windowRead: { current: null }, chatHistoryEpoch: { current: 0 },
      windowAnchor, onAuthChangeHint(fn) { authChanged = fn; listeners++; return () => listeners--; },
      setReading: value => { published = value; },
      fetch: async (url, opts) => {
        request = { url, ...opts };
        return { ok: true, json: () => new Promise(resolve => { response = resolve; }) };
      },
    });
    const controller = new AbortController();
    const record = { panel: "chat", thread: "8", revision: "chat:7:6:rev", anchor: "2.msg_3", offset: 0 };
    if (reason === "already-loaded") loaded.set(8, "rev");
    owner.prepareRestore(record, controller.signal);
    if (reason === "already-loaded") { assert(!request); continue; }
    await new Promise(resolve => setImmediate(resolve));
    assert.match(request.url, /sessionId=8&windowAt=2.msg_3/);
    assert.equal(request.headers["x-breadboard-chat-revision"], record.revision);
    if (reason === "full") loaded.set(8, "rev");
    if (reason === "account") { authChanged(); assert(request.signal.aborted); }
    response({ window: { thread: 8 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(!!published, reason === "success");
    controller.abort();
    assert.equal(published, null);
    assert.equal(listeners, 0);
  }
});

test("PDF adapter rejects pending annotations, checks page count and restores scale and page", () => {
  const ref = current => ({ current });
  const viewer = { pagesCount: 123, currentScale: 1.5, currentPageNumber: 92, pagesRotation: 90 };
  const container = { scrollTop: 100, scrollLeft: 124, getBoundingClientRect: () => ({ top: 20 }) };
  const save = { dirty: false };
  const redo = ref(false), outlineChanged = ref(false);
  const page = adapter("gardens/[clusterSlug]/pdf/[slug]/pdf-viewer-client.tsx", {
    viewerUserId: 7, sourceUrl: null, temporary: false, embeddedInBrowser: false, framed: false,
    pdfDocumentRef: ref({ fingerprints: ["a1", null] }), pdfViewerRef: ref(viewer), containerRef: ref(container),
    restoredPageRef: ref(true), opening: false, error: "", mode: "select", pageNumberDraft: null,
    saveState: "saved", saveTimeoutRef: ref(null), pointerSaveTimersRef: ref(new Set()),
    readOnly: false, saveQueue: { snapshot: { state: "saved" } }, saveSessionRef: ref(save), hasInMemoryUndoRef: ref(false),
    pendingStamp: null, toolsOpen: false, toolRunning: false, fastReadLoading: false, fastReadNote: null,
    editingTitle: false, savingTitle: false, printPreparingRef: ref(false), printPreviewBytes: null,
    exporting: false, artifactReviewOpen: false, artifactReview: "", collapsedOutlineKeys: new Set(["chapter-1"]),
    hasInMemoryRedoRef: redo, outlineChangedRef: outlineChanged,
    highlightsSettled: () => true, document: { querySelector: () => ({}) }, outlineOpen: true,
    viewerRef: ref({ querySelector: () => ({ getBoundingClientRect: () => ({ top: -60 }) }) }),
    setOutlineOpen: () => {},
  });
  const record = page.snapshot();
  assert.equal(record.offset, -80);
  save.dirty = true;
  assert.equal(page.snapshot(), null);
  save.dirty = false;
  for (const veto of [outlineChanged, redo]) {
    veto.current = true;
    assert.equal(page.snapshot(), null);
    veto.current = false;
  }
  viewer.currentPageNumber = 1;
  viewer.currentScale = 1;
  viewer.pagesRotation = 0;
  container.scrollLeft = 0;
  assert.equal(page.restore({ ...record, page: 124 }), false);
  assert.equal(page.restore({ ...record, anchor: "45:123" }), false);
  assert.equal(page.restore({ ...record, panel: "page" }), false);
  assert.equal(viewer.currentPageNumber, 1);
  assert.equal(page.restore(record), true);
  assert.equal(viewer.currentPageNumber, 92);
  assert.equal(viewer.currentScaleValue, "1.5");
  assert.equal(viewer.pagesRotation, 90);
  assert.equal(container.scrollLeft, 124);
});

test("nested PDF.js editor event details preserve undo and redo across selection changes", () => {
  const source = fs.readFileSync(new URL("../src/app/gardens/[clusterSlug]/pdf/[slug]/pdf-viewer-client.tsx", import.meta.url), "utf8");
  const event = source.match(/onViewerEvent\("annotationeditorstateschanged", \(event\) => \{([\s\S]*?)^        }\);/m)?.[1];
  assert.ok(event);
  const { code } = transformSync(event, { loader: "ts" });
  const undo = { current: false }, redo = { current: false };
  const update = new Function("event", "hasInMemoryUndoRef", "hasInMemoryRedoRef", "readOnly", code);
  update({ details: { hasSomethingToUndo: true } }, undo, redo, true);
  update({ details: { hasSelectedEditor: false } }, undo, redo, true);
  assert.equal(undo.current, true);
  update({ details: { hasSomethingToUndo: false, hasSomethingToRedo: true } }, undo, redo, true);
  assert.equal(undo.current, false);
  assert.equal(redo.current, true);
});

function fixture(trace = "1", presentedWorkEnabled = true) {
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    hidden: false, documentElement: { dataset: {} }, getSelection: () => null,
    querySelector: () => null, querySelectorAll: () => [],
  });
  const timers = new Map(), frames = new Map(), listeners = new Set();
  let serial = 0;
  const set = (fn, delay) => { timers.set(++serial, { fn, delay }); return serial; };
  const clear = id => timers.delete(id);
  Object.assign(window, { setInterval: set, clearInterval: clear, setTimeout: set, clearTimeout: clear, scrollY: 0, scrollX: 0,
    sessionStorage: { length: 0 } });
  const globals = {
    window, document, location: { pathname: "/settings" },
    requestAnimationFrame: fn => { frames.set(++serial, fn); return serial; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  const state = { enabled: true, selfId: 1, activeId: 1, visibleIds: [1] };
  const bridge = {
    subscribeDesktopTabs: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    getDesktopTabsSnapshot: () => state, isTerminalBrowsing: () => false,
    isAmbientTabPresented: () => state.visibleIds.includes(state.selfId),
  };
  const work = load("lib/presented-work.ts", {
    "./desktop-browser-tabs.ts": bridge, "./resource-experiments.ts": { presentedWorkEnabled },
  }, globals);
  let now = 0;
  const performanceClient = load("lib/performance/client.ts", {
    "./interaction-trace.ts": interactions, "./summary.ts": summary,
  }, { window, performance: { now: () => now }, process: { env: { NEXT_PUBLIC_BREADBOARD_PERF_TRACE: trace } } });
  const queue = load("lib/chat-follow-up-queue.ts", {}, globals);
  const lifecycle = load("lib/tab-lifecycle.ts", {
    "./presented-work.ts": work, "./auth-events.ts": { AUTH_CHANGED_EVENT: "account" },
    "./chat-follow-up-queue.ts": queue,
    "./performance/client.ts": performanceClient,
  }, globals);
  function present(activeId, visibleIds) {
    Object.assign(state, { activeId, visibleIds });
    for (const listener of listeners) listener();
  }
  function hide(hidden) {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  }
  return { work, queue, state, lifecycle, present, hide, globals, timers, frames, listeners, window, document, advance(ms) { now += ms; } };
}

test("covered Broski skips layout and GPU work but returns with the uninterrupted pose and theme", () => {
  function run(cover) {
    const f = fixture("0", false);
    let copies = 0, layouts = 0, commands = 0;
    const gl = new Proxy({}, { get: (_, property) => (...args) => {
      commands++;
      if (property === "isContextLost") return false;
      if (property === "getUniformLocation") return args[1];
      return true;
    } });
    f.document.createElement = () => ({ getContext: () => gl });
    const canvas = {
      get clientWidth() { layouts++; return 60; },
      clientHeight: 60,
      getContext: () => ({ clearRect() {}, drawImage() { copies++; } }),
    };
    let visibility;
    class VisibilityObserver {
      constructor(callback) { visibility = callback; }
      observe(target) { assert.equal(target, canvas); }
      disconnect() { visibility = null; }
    }
    const engine = load("app/components/effects/broski/broski-engine.ts", {
      "./broski-stage.ts": { STAGE_GESTURES },
      "../../../../lib/presented-work.ts": f.work,
    }, {
      ...f.globals,
      IntersectionObserver: VisibilityObserver,
      Math: Object.assign(Object.create(Math), { random: () => 0.4 }),
    });
    const it = engine.newBroskiInstance(canvas, false);
    const unregister = engine.registerBroski(it);
    let now = 0;
    function tick() {
      assert.equal(f.frames.size, 1);
      const [[id, frame]] = f.frames;
      f.frames.delete(id);
      frame(now += 16);
    }
    visibility([{ isIntersecting: true }, { isIntersecting: false }]);
    tick();
    assert.deepEqual([layouts, copies], [0, 0]);
    visibility([{ isIntersecting: false }, { isIntersecting: true }]);
    tick();
    assert.equal(copies, 1);
    const initial = commands;
    if (cover) f.present(2, [2]);
    it.dark = 1;
    for (let n = 0; n < 180; n++) {
      if (n === 150) it.engine.perform("giggle");
      tick();
    }
    if (cover) assert.deepEqual([commands, layouts, copies], [initial, 1, 1]);
    const previous = copies;
    f.present(1, [2]); // incoming
    tick();
    f.present(2, [1, 2]); // split
    tick();
    f.hide(true);
    tick();
    assert.equal(copies, previous + 2);
    unregister();
    assert.equal(visibility, null);
    assert.equal(f.frames.size, 0);
    return [it.engine.pose, it.darkSpring.value];
  }
  assert.deepEqual(run(true), run(false));
});

test("a read-only restore hint runs once and is cancelled on input, auth, hide, unmount or a full restore", () => {
  for (const reason of ["input", "account", "hide", "unmount", "ready"]) {
    const f = fixture();
    const record = { version: 1, revision: "chat:1", panel: "chat", thread: "2", anchor: "10.msg_4" };
    const signals = [];
    let ready = false;
    const dispose = f.lifecycle.installTabLifecycle(() => ({
      snapshot: () => ready ? record : null,
      prepareRestore: (saved, signal) => { assert.equal(saved, record); signals.push(signal); },
      restore: () => ready,
    }));
    const lifecycle = f.window.__breadboardTabLifecycle;
    assert.equal(lifecycle.restore(record), false);
    assert.equal(lifecycle.restore(record), false);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);
    if (reason === "hide") f.present(2, [2]);
    else if (reason === "unmount") dispose();
    else if (reason === "ready") { ready = true; assert(lifecycle.restore(record)); }
    else f.window.dispatchEvent(new Event(reason));
    assert.equal(signals[0].aborted, true, reason);
    if (reason !== "unmount") dispose();
  }
});

test("the interaction recorder measures one restore across probes without retaining any saved fields", () => {
  const f = fixture();
  const record = { version: 1, revision: "private-revision", thread: "private-id", anchor: "private-anchor" };
  let owner = null;
  const dispose = f.lifecycle.installTabLifecycle(() => owner);
  const api = f.window.__breadboardTabLifecycle;
  assert.equal(f.window.__breadboardPerformance, undefined);
  assert.equal(api.restore(record), false);
  f.advance(40);
  assert.equal(api.restore(record), false);
  assert.equal(f.timers.size, 1);
  const perf = f.window.__breadboardPerformance;
  assert.equal(perf.pending().length, 1);
  f.advance(80);
  owner = { snapshot: () => record, restore: () => { f.advance(2); return true; } };
  assert.equal(api.restore(record), true);
  assert.equal(api.restore(record), false);
  dispose();
  assert.equal(f.timers.size + perf.pending().length, 0);
  assert.equal(perf.records().length, 1);
  const [event] = perf.records();
  assert.equal(event.feature, "document-restore");
  assert.equal(event.outcome, "usable");
  assert.equal(event.durationMs, 122);
  assert.deepEqual(event.marks, [{ name: "owner-ready", at: 120 }, { name: "state-applied", at: 122 }]);
  assert.equal(perf.report().features[0].cold.p95, 122);
  assert.doesNotMatch(JSON.stringify(event), /private-/);
});

test("a delayed restore probe cannot alter a covered document, an unknown identity, or a hidden split", () => {
  for (const target of ["incoming", "split", "gesture"]) {
    const f = fixture();
    const record = { version: 1, revision: "settings:7" };
    let ready = false, writes = 0;
    const dispose = f.lifecycle.installTabLifecycle(() => ({
      snapshot: () => ready ? record : null,
      restore: () => { writes++; return true; },
    }));
    const api = f.window.__breadboardTabLifecycle;
    assert.equal(api.restore(record), false);
    f.present(2, [2]);
    ready = true;
    assert.equal(api.restore(record), false);
    f.state.selfId = null;
    assert.equal(api.restore(record), false);
    f.state.selfId = 1;
    f.hide(true);
    f.present(2, [1, 2]);
    assert.equal(api.restore(record), false);
    if (target === "gesture") f.window.dispatchEvent(new Event("beforeinput"));
    if (target === "incoming") f.present(1, [2]);
    f.hide(false);
    assert.equal(writes, 0);
    assert.equal(api.restore(record), target !== "gesture");
    assert.equal(writes, target === "gesture" ? 0 : 1);
    dispose();
  }
});

test("composition, unsupported focus and follow-ups outside the selected chat protect the entire document", () => {
  const f = fixture();
  const record = { version: 1, revision: "settings:7" };
  const dispose = f.lifecycle.installTabLifecycle(() => ({ snapshot: () => record }));
  const api = f.window.__breadboardTabLifecycle;
  f.window.dispatchEvent(new Event("compositionstart"));
  assert.equal(api.snapshot(), null);
  f.window.dispatchEvent(new Event("compositionend"));
  assert.deepEqual(api.snapshot(), record);
  f.document.activeElement = { matches: () => true };
  assert.equal(api.snapshot(), null);
  f.document.activeElement = null;
  f.window.sessionStorage = { length: 1, key: () => "breadboard:queued-follow-ups:other" };
  assert.equal(api.snapshot(), null);
  f.window.sessionStorage = { length: 0 };
  f.queue.updateFollowUps("other", () => [{ conversationKey: "other", text: "pending" }]);
  assert.equal(api.snapshot(), null);
  f.present(2, [2]);
  assert.equal(api.setSleeping(true), false);
  f.queue.updateFollowUps("other", () => []);
  assert.deepEqual(api.snapshot(), record);
  dispose();
});

test("the idle veto covers live work independently of restoration and expires after unmount", () => {
  const f = fixture();
  let owner = { snapshot: () => null, canDiscard: () => true };
  const dispose = f.lifecycle.installTabLifecycle(() => owner);
  const api = f.window.__breadboardTabLifecycle;
  assert.equal(api.canDiscard(), true);
  f.window.dispatchEvent(new Event("compositionstart"));
  assert.equal(api.canDiscard(), false);
  f.window.dispatchEvent(new Event("compositionend"));
  f.queue.updateFollowUps("other", () => [{ conversationKey: "other", text: "pending" }]);
  assert.equal(api.canDiscard(), false);
  f.queue.updateFollowUps("other", () => []);
  owner = { snapshot: () => null };
  assert.equal(api.canDiscard(), false, "owner without an explicit decision requires a safe snapshot");
  owner = { snapshot: () => ({ version: 1, revision: "ready" }) };
  assert.equal(api.canDiscard(), true);
  f.window.dispatchEvent(new Event("account"));
  assert.equal(api.canDiscard(), false);
  dispose();
  assert.equal(api.canDiscard(), false);
});

test("restore failures, cancellations and timeouts are retained once and tracing off schedules no work", () => {
  const record = { version: 1, revision: "private-revision" };
  for (const reason of ["mismatch", "error", "account", "keydown", "covered", "unmount", "timeout", "disabled"]) {
    const f = fixture(reason === "disabled" ? "0" : "1");
    let owner = null;
    const dispose = f.lifecycle.installTabLifecycle(() => owner);
    const api = f.window.__breadboardTabLifecycle;
    assert.equal(api.restore(record), false);
    const perf = f.window.__breadboardPerformance;
    if (reason === "disabled") {
      assert.equal(perf, undefined);
      assert.equal(f.timers.size, 0);
      dispose();
      continue;
    }
    if (reason === "mismatch" || reason === "error") {
      owner = {
        snapshot: () => reason === "mismatch" ? { ...record, revision: "other" } : record,
        restore: () => { throw Error("private-error"); },
      };
      assert.equal(api.restore(record), false);
      assert.equal(api.restore(record), false);
    } else if (reason === "timeout") {
      const [{ fn, delay }] = f.timers.values();
      f.advance(delay);
      fn();
    } else if (reason === "covered") f.present(2, [2]);
    else if (reason !== "unmount") f.window.dispatchEvent(new Event(reason));
    dispose();
    assert.equal(perf.pending().length + f.timers.size, 0);
    const outcome = reason === "timeout" ? "timeout" : ["error", "mismatch"].includes(reason) ? "failed" : "cancelled";
    assert.deepEqual(perf.records().map(event => event.outcome), [outcome], reason);
    assert.doesNotMatch(JSON.stringify(perf.records()), /private-/);
  }
});

test("background sleep, explicit and automatic wake share the recorder and exclude cleanup", () => {
  const f = fixture();
  const owner = { snapshot: () => ({ version: 1, revision: "private-revision" }), sleep: () => f.advance(5) };
  const dispose = f.lifecycle.installTabLifecycle(() => owner);
  const api = f.window.__breadboardTabLifecycle;
  assert.equal(api.setSleeping(false), true);
  assert.equal(f.window.__breadboardPerformance, undefined);
  for (const automatic of [true, false]) {
    f.present(2, [2]);
    assert.equal(api.setSleeping(true), true);
    assert.equal(api.setSleeping(true), true);
    if (automatic) f.present(1, [1]);
    assert.equal(api.setSleeping(false), true);
    f.present(1, [1]);
  }
  f.present(2, [2]);
  assert.equal(api.setSleeping(true), true);
  owner.snapshot = () => null;
  assert.equal(api.setSleeping(true), false);
  dispose();
  const perf = f.window.__breadboardPerformance;
  const sleep = ["document-sleep", "usable", true, 5];
  const wake = ["document-wake", "usable", false, 0];
  assert.deepEqual(perf.records().map(item => [item.feature, item.outcome, item.background, item.durationMs]),
    [sleep, wake, sleep, wake, sleep]);
  assert.equal(perf.report().features.length, 2);
  assert.doesNotMatch(JSON.stringify(perf.records()), /private-/);
});

test("failed sleep rolls back and a failed wake still resumes independent subscribers", () => {
  const f = fixture();
  let fail = true, reads = 0;
  const dispose = f.lifecycle.installTabLifecycle(() => ({
    snapshot: () => ({ version: 1, revision: "private-revision" }),
    sleep: () => { if (fail) throw Error("private-error"); },
  }));
  const api = f.window.__breadboardTabLifecycle;
  f.present(2, [2]);
  assert.equal(api.setSleeping(true), false);
  assert.equal(f.document.documentElement.dataset.breadboardSleeping, undefined);
  fail = false;
  const broken = f.work.presentedInterval(() => { throw Error("private-error"); }, 300);
  const normal = f.work.presentedInterval(() => { reads++; }, 300);
  assert.equal(api.setSleeping(true), true);
  f.present(1, [1]);
  assert.equal(api.setSleeping(false), false);
  assert.equal(reads, 1);
  const events = f.window.__breadboardPerformance.records();
  assert.deepEqual(events.map(item => item.outcome), ["failed", "usable", "failed"]);
  assert.doesNotMatch(JSON.stringify(events), /private-/);
  broken.stop();
  normal.stop();
  dispose();
});

test("only opted-in polls wait while a focused or unfocused desktop window is minimized", () => {
  for (const enabled of [false, true]) {
    const f = fixture("0", enabled);
    let quiet = 0, required = 0, ordinary = 0;
    const polls = [
      f.work.presentedInterval(() => quiet++, 5_000, { deferCovered: true, focus: true }),
      f.work.presentedInterval(() => required++, 5_000, { deferCovered: true, keepAlive: () => true }),
      f.work.presentedInterval(() => ordinary++, 5_000),
    ];
    const tick = () => { for (const timer of [...f.timers.values()]) timer.fn(); };
    const minimize = value => {
      f.state.windowMinimized = value;
      f.present(2, [1, 2]);
    };
    f.state.windowFocused = false;
    f.present(2, [1, 2]);
    tick();
    assert.deepEqual([quiet, required, ordinary], [1, 1, 1], "an unfocused visible split stays live");
    minimize(true);
    assert.equal(f.work.pagePresented(), true, "drawing and tab restoration keep their presentation policy");
    for (let i = 0; i < 60; i++) tick();
    assert.deepEqual([quiet, required, ordinary], [1, 61, 61]);
    minimize(false);
    f.window.dispatchEvent(new Event("focus"));
    assert.equal(quiet, 2, "one catch-up on restore even if focus follows");
    tick();
    assert.equal(quiet, 3);
    minimize(true);
    f.present(2, [2]);
    f.state.windowMinimized = false;
    f.present(2, [2]);
    tick();
    assert.equal(quiet, 3, "a covered pane stays deferred when a different tab returns");
    f.present(1, [2]);
    assert.equal(quiet, 4, "the incoming pane catches up once");
    minimize(true);
    for (const poll of polls) poll.stop();
    minimize(false);
    assert.equal(quiet, 4);
    assert.equal(f.timers.size + f.listeners.size, 0);
  }
});

test("a native window behind a tab delays only opted-in polls and catches up once when due", () => {
  const f = fixture("0", false);
  let reads = 0, active = 0, ordinary = 0;
  const quiet = f.work.presentedInterval(() => reads++, 3_000, { deferCovered: true, focus: true });
  const critical = f.work.presentedInterval(() => active++, 3_000, { deferCovered: true, keepAlive: () => true });
  const normal = f.work.presentedInterval(() => ordinary++, 3_000);
  const tick = () => { for (const t of f.timers.values()) t.fn(); };
  for (let i = 0; i < 100; i++) {
    f.present(2, [2]);
    f.present(1, [1]);
  }
  assert.equal(reads, 0);
  f.present(2, [2]);
  assert.equal(f.document.hidden, false);
  for (let i = 0; i < 20; i++) tick();
  assert.deepEqual([reads, active, ordinary], [0, 20, 20]);
  f.present(2, [1, 2]);
  f.window.dispatchEvent(new Event("focus"));
  assert.equal(reads, 1);
  tick();
  f.present(1, [2]);
  tick();
  assert.equal(reads, 3, "visible split and incoming tab remain current");
  f.present(2, [2]);
  tick();
  f.hide(true);
  f.present(1, [1]);
  assert.equal(reads, 3);
  f.hide(false);
  f.window.dispatchEvent(new Event("focus"));
  assert.equal(reads, 4, "simultaneous visibility and focus catch up once");
  f.present(2, [2]);
  tick();
  quiet.stop(); critical.stop(); normal.stop();
  f.present(1, [1]);
  assert.equal(reads, 4);
  assert.equal(f.timers.size + f.listeners.size, 0);
});

test("covered intervals stop, keep active work, respect split and arriving panes and coalesce 100 resumes", () => {
  const f = fixture();
  let reads = 0;
  const poll = f.work.presentedInterval(() => reads++, 2_000, { focus: true });
  const active = f.work.presentedInterval(() => {}, 5_000, { keepAlive: () => true });
  for (let cycle = 0; cycle < 100; cycle++) {
    f.present(2, [2]);
    assert.deepEqual([...f.timers.values()].map(item => item.delay), [5_000]);
    f.hide(true);
    f.present(1, [2]);
    assert.equal(f.timers.size, 1);
    f.hide(false);
    f.window.dispatchEvent(new Event("focus"));
    f.present(2, [1, 2]);
    assert.equal(f.timers.size, 2);
    assert.equal(reads, cycle + 1);
  }
  poll.settled(false);
  assert.ok([...f.timers.values()].some(entry => entry.delay === 4_000));
  poll.settled(true);
  assert.ok([...f.timers.values()].some(entry => entry.delay === 2_000));
  poll.stop();
  active.stop();
  poll.settled(false);
  assert.equal(f.timers.size + f.listeners.size, 0);
});

test("restore requires ready data and matching revision, thread and document, and stops on gestures or signout", () => {
  const record = { version: 1, revision: "chat:1:2:2026", thread: "4", panel: "chat", anchor: "3", offset: -3 };
  for (const interruption of ["pointerdown", "keydown", "wheel", "input", "account", "route", null]) {
    const f = fixture();
    let owner = null, accepted = 0, slept = 0;
    const dispose = f.lifecycle.installTabLifecycle(() => owner);
    const api = f.window.__breadboardTabLifecycle;
    assert.equal(api.snapshot(), null);
    assert.equal(api.restore(record), false);
    f.present(2, [2]);
    assert.equal(api.setSleeping(true), false);
    owner = { snapshot: () => record, sleep: () => slept++, restore: () => { accepted++; return true; } };
    for (const bad of [{ revision: "chat:2:2:2026" }, { thread: "5" }, { anchor: "a b" }, { body: "text" },
      { zoom: 21 }, { page: 1.5 }, { offset: Infinity }, { version: 2 }, { focus: "a".repeat(193) }]) {
      assert.equal(api.restore({ ...record, ...bad }), false);
    }
    assert.equal(api.setSleeping(true), true);
    assert.equal(api.setSleeping(true), true);
    assert.equal(slept, 1);
    f.present(1, [1]);
    assert.equal(f.document.documentElement.dataset.breadboardSleeping, undefined);
    assert.equal(api.setSleeping(true), false);
    if (interruption === "route") f.globals.location.pathname = "/other";
    else if (interruption) f.window.dispatchEvent(new Event(interruption));
    assert.equal(api.restore(record), !interruption);
    assert.equal(api.restore(record), false);
    assert.equal(accepted, interruption ? 0 : 1);
    if (interruption === "account") assert.equal(api.snapshot(), null);
    dispose();
    assert.equal(api.snapshot(), null);
    assert.equal(f.window.__breadboardTabLifecycle, undefined);
    assert.equal(f.listeners.size, 0);
  }
});

test("assistant scene cancels hidden draws, drops obsolete capture pixels and captures once on return", async () => {
  const f = fixture();
  const pending = [];
  const scene = load("app/components/hermes/liquid-glass-scene.ts", {
    "html-to-image": { toCanvas: () => new Promise(resolve => pending.push(resolve)) },
    "@/app/components/canvas-resource": { releaseCanvasPixels },
    "@/lib/resource-experiments": { presentedWorkEnabled: true },
  }, f.globals);
  const canvas = { width: 400, height: 42, dataset: {}, getContext: () => null };
  let paints = 0;
  const source = scene.createPageSceneSource({
    sceneRoot: { getBoundingClientRect: () => ({ top: 0, left: 0, width: 400, height: 600 }), children: [] },
    exclude: [], canvas, transparentFloor: () => false, onPainted: () => paints++,
  });
  const fire = () => {
    const callbacks = [...f.timers.values()];
    f.timers.clear();
    for (const entry of callbacks) entry.fn();
  };
  source.setPresented(true);
  fire();
  assert.equal(pending.length, 1);
  source.setPresented(false);
  for (let i = 0; i < 100; i++) { source.repaint(); source.scheduleCapture(); }
  assert.equal(f.frames.size + f.timers.size, 0);
  source.setPresented(true);
  const stale = { width: 400, height: 600 };
  pending.shift()(stale);
  await Promise.resolve();
  assert.deepEqual(stale, { width: 0, height: 0 });
  assert.equal(f.timers.size, 1);
  fire();
  const current = { width: 400, height: 600 };
  pending.shift()(current);
  await Promise.resolve();
  assert.equal(f.frames.size, 1);
  assert.equal(paints, 0);
  for (const frame of f.frames.values()) frame();
  assert.equal(paints, 1);
  source.destroy();
  assert.equal(current.width + canvas.width, 0);
});

test("an oversized forced summary supersedes the older small result", async () => {
  const f = fixture();
  let calls = 0;
  const client = load("lib/hermes/session-client.ts", {
    "../cache-weight.ts": { cacheWeight }, "../auth-events.ts": { AUTH_CHANGED_EVENT: "account" },
    "../resource-experiments.ts": { cacheBoundsEnabled: true },
  }, {
    ...f.globals, setTimeout: f.window.setTimeout, clearTimeout: f.window.clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({
      sessions: [{ id: String(++calls), title: calls === 2 ? "x".repeat(1024 * 1024) : "small" }],
    }) }),
  });
  const read = async force => (await client.loadHermesSessionSummaries("garden_chat", { force }))[0].id;
  assert.equal(await read(false), "1");
  assert.equal(await read(true), "2");
  assert.equal(await read(false), "3");
  assert.equal(await read(false), "3");
  assert.equal(calls, 3);
});

test("oversized or expired transcripts are not retained, active and saving chats remain pinned", async t => {
  const large = { id: "sample", messages: [{ text: "a".repeat(4 * 1024 * 1024) }] };
  assert.ok(cacheWeight(large) > 8 * 1024 * 1024);
  assert.deepEqual(transcriptsToRelease([1, 2, 3, 4], new Set([1, 2]), 5, {
    bytes: 128, weight: id => id === 4 ? 12 : cacheWeight(large),
  }), [3]);
  const f = fixture();
  let calls = 0;
  const client = load("lib/hermes/session-client.ts", {
    "../cache-weight.ts": { cacheWeight }, "../auth-events.ts": { AUTH_CHANGED_EVENT: "account" },
    "../resource-experiments.ts": { cacheBoundsEnabled: true },
  }, {
    ...f.globals, setTimeout: f.window.setTimeout, clearTimeout: f.window.clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ session: ++calls === 1 ? large : { id: "sample" } }) }),
  });
  const args = ["garden_chat", "sample"];
  assert.equal(await client.prefetchHermesSessionDetail(...args), large);
  assert.equal(client.cachedHermesSessionDetail(...args), null);
  const small = await client.prefetchHermesSessionDetail(...args);
  assert.equal(client.cachedHermesSessionDetail(...args), small);
  assert.equal(calls, 2);
  t.mock.method(Date, "now", () => 1e15);
  const expiry = [...f.timers.values()][0];
  expiry.fn();
  assert.equal(client.cachedHermesSessionDetail(...args), null);
  await client.prefetchHermesSessionDetail(...args);
  f.window.dispatchEvent(new Event("account"));
  assert.equal(client.cachedHermesSessionDetail(...args), null);
});

test("authenticated preference polls bypass quota probes, voice requests still resolve the model", async () => {
  let probes = 0, reads = 0;
  const route = load("app/api/profile/voice-assistant/route.ts", {
    "@/lib/db": {}, "@/lib/server-auth": { requireUserId: async () => 7 },
    "@/lib/hermes/route-core": {}, "@/lib/request-origin": {}, "@/lib/speech/assistant-preferences": {},
    "@/lib/speech/assistant-store": { readVoiceAssistantPreferences: () => { reads++; return { voiceModel: "test" }; } },
    "@/lib/hermes/runtime-store": {}, "@/lib/ai-models": {}, "@/lib/chatmock-server": { resolveChatmockBaseUrl: () => ({}) },
    "@/lib/speech/voice-quota-fallback": { voiceModelWithQuotaFallback: async () => { probes++; return "fallback"; } },
  });
  const request = new Request("http://fixture.invalid", { headers: { "X-Breadboard-Preferences-Only": "1" } });
  for (let i = 0; i < 100; i++) {
    const response = await route.GET(request);
    assert.deepEqual(await response.json(), { userId: "7", preferences: { voiceModel: "test" } });
  }
  assert.equal(reads, 100);
  assert.equal(probes, 0);
  const response = await route.GET(new Request("http://fixture.invalid"));
  assert.equal((await response.json()).effectiveVoiceModel, "fallback");
  assert.equal(probes, 1);
});

test("activity reads share one in-flight request per account and release expired results", async () => {
  let user = 7, reads = 0;
  const pending = [], expirations = [];
  const route = load("app/api/agent-activity/route.ts", {
    "next/server": { NextResponse: Response },
    "@/lib/server-auth": { requireUserId: async () => user, RouteError: Error },
    "@/lib/notch-agent-activity": { readNotchAgentActivity: () => {
      reads++;
      return new Promise(resolve => pending.push(resolve));
    } },
  }, { setTimeout: fn => { expirations.push(fn); return { unref() {} }; } });
  const a = route.GET(), b = route.GET();
  user = 8;
  const c = route.GET();
  await Promise.resolve();
  assert.equal(reads, 2);
  pending[0]({ id: "first" });
  pending[1]({ id: "second" });
  const ids = await Promise.all([a, b, c, route.GET()].map(async request => (await (await request).json()).id));
  assert.deepEqual(ids, ["first", "first", "second", "second"]);
  for (const expire of expirations) expire();
  const d = route.GET();
  await Promise.resolve();
  assert.equal(reads, 3);
  pending[2]({ id: "fresh" });
  assert.equal((await (await d).json()).id, "fresh");
});

test("dashboard trace counters do not expose paths, query strings or chat ids", () => {
  const counters = dashboardResourceCounters();
  for (let i = 0; i < 50; i++) counters.start("GET", "/api/hermes/sessions/private-id/goal");
  counters.start("GET", "/private-content?secret=value");
  counters.start("POST", "/api/profile/voice-assistant");
  for (let i = 0; i < 48; i++) counters.finish(true);
  counters.finish(false);
  const sample = counters.sample();
  assert.equal(sample.reads.goals, 50);
  assert.equal(sample.pending, 3);
  assert.equal(sample.peak, 52);
  assert.equal(sample.aborted, 1);
  assert.doesNotMatch(JSON.stringify(sample), /private|secret|\/api/);
});
