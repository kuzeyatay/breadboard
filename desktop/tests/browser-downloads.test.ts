import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Session } from "electron";
import { BrowserDownloads, BROWSER_DOWNLOADS_FILE } from "../src/main/browser-downloads";
import { isBrowserDownloadCommand, IPC_CHANNELS } from "../src/shared/ipc-contract";
import { createDesktopApi } from "../src/preload/preload";

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-downloads-"));
  const session = new EventEmitter();
  const opened: string[] = [];
  const shown: string[] = [];
  const files = { openPath: async (file: string) => { opened.push(file); return ""; }, showItemInFolder: (file: string) => { shown.push(file); } };
  const store = new BrowserDownloads(dir, files);
  store.attach(session as Session);
  function download(filename = "example.txt", mimeType = "application/octet-stream") {
    const item = Object.assign(new EventEmitter(), {
      bytes: 0,
      getFilename: () => filename,
      getMimeType: () => mimeType,
      getURL: () => "https://example.com/file",
      getSavePath: () => path.join(dir, filename),
      getReceivedBytes: () => item.bytes,
      getTotalBytes: () => 100,
      cancel: () => item.emit("done", {}, "cancelled"),
    });
    session.emit("will-download", {}, item);
    return item;
  }
  return { dir, store, session, download, opened, shown, files, cleanup() {
    store.flush();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  } };
}

test("the toolbar gets counters, the card gets five active-first items, and the library stays complete", async () => {
  const f = fixture();
  try {
    const first = f.download("private-in-progress.zip");
    for (let i = 0; i < 9; i++) f.download("private-" + i).emit("done", {}, "completed");
    const toolbar = f.store.snapshot("toolbar");
    assert.deepEqual(toolbar, { items: [], error: null, activity: { progressing: 1, autoOpenSequence: 10 } });
    assert.doesNotMatch(JSON.stringify(toolbar), /private|example|https/);
    const all = f.store.snapshot();
    assert.equal(all.items.length, 10);
    assert.deepEqual(f.store.snapshot("popover").items,
      all.items.sort((a, b) => Number(b.active) - Number(a.active) || b.startedAt - a.startedAt).slice(0, 5));
    const native = f.store.startNative("test", "https://example.org", () => {});
    assert.deepEqual(f.store.snapshot("toolbar").activity, { progressing: 2, autoOpenSequence: 10 });
    native.finish("cancelled");
    first.emit("done", {}, "cancelled");
    assert.deepEqual(f.store.snapshot("toolbar").activity, { progressing: 0, autoOpenSequence: 10 });
    assert.deepEqual(new BrowserDownloads(f.dir, f.files).snapshot("toolbar").activity,
      { progressing: 0, autoOpenSequence: 0 });
    await f.store.command({ type: "clear" });
    f.download("after-clear");
    assert.deepEqual(f.store.snapshot("toolbar").activity, { progressing: 1, autoOpenSequence: 11 });
  } finally { f.cleanup(); }
});

test("a closing download does not break terminal recording or the other shutdown callbacks", () => {
  const f = fixture();
  try {
    const fail = (): never => { throw new Error("Object has been destroyed"); };
    f.session.emit("will-download", {}, { getSavePath: fail });
    assert.equal(f.store.snapshot().items.length, 0);
    const closed = f.download();
    closed.getSavePath = fail;
    closed.emit("done", {}, "cancelled");
    closed.emit("updated", {}, "progressing");
    assert.equal(f.store.snapshot().items[0]?.active, false);
    assert.equal(f.store.snapshot().items[0]?.state, "cancelled");
    let cancelled = 0;
    f.store.startNative("one", "https://example.org/1", fail);
    f.store.startNative("two", "https://example.org/2", () => { cancelled++; });
    f.store.prepareForQuit();
    f.store.prepareForQuit();
    f.download("late");
    assert.equal(cancelled, 1);
    assert.deepEqual(new BrowserDownloads(f.dir, f.files).snapshot().items.map(item => item.state),
      ["interrupted", "interrupted", "cancelled"]);
  } finally { f.cleanup(); }
});

test("download progress and completion persist; restarted active transfers become interrupted", () => {
  const f = fixture();
  try {
    f.store.attach(f.session as Session);
    const complete = f.download();
    complete.bytes = 100;
    complete.emit("done", {}, "completed");
    const partial = f.download("large.zip");
    partial.bytes = 35;
    partial.emit("updated", {}, "progressing");
    f.store.flush();
    const restarted = new BrowserDownloads(f.dir, f.files);
    const items = restarted.snapshot().items;
    assert.equal(items.length, 2, "attaching twice must not duplicate downloads");
    assert.equal(items[0]!.state, "interrupted");
    assert.equal(items[0]!.active, false);
    assert.equal(items[0]!.receivedBytes, 35);
    assert.equal(items[1]!.state, "completed");
    assert.equal(items[1]!.receivedBytes, 100);
  } finally { f.cleanup(); }
});

test("download actions use recorded files and clearing history keeps files and active transfers", async () => {
  const f = fixture();
  try {
    const item = f.download();
    const id = f.store.snapshot().items[0]!.id;
    assert.equal((await f.store.command({ type: "open", id })).ok, false);
    item.emit("done", {}, "completed");
    assert.match((await f.store.command({ type: "open", id })).error!, /moved or deleted/);
    const file = path.join(f.dir, "example.txt");
    fs.writeFileSync(file, "downloaded file");
    assert.equal((await f.store.command({ type: "open", id })).ok, true);
    assert.equal((await f.store.command({ type: "show", id })).ok, true);
    assert.deepEqual(f.opened, [file]);
    assert.deepEqual(f.shown, [file]);
    f.download("still-downloading.zip");
    const active = f.store.snapshot().items[0]!.id;
    await f.store.command({ type: "clear" });
    assert.deepEqual(f.store.snapshot().items.map(item => item.id), [active]);
    assert.equal(fs.existsSync(file), true);
    assert.equal((await f.store.command({ type: "cancel", id: active })).ok, true);
    assert.equal(f.store.snapshot().items[0]!.state, "cancelled");
    await f.store.command({ type: "remove", id: active });
    assert.deepEqual(new BrowserDownloads(f.dir, f.files).snapshot().items, []);
  } finally { f.cleanup(); }
});

test("PDF opens use the saved copy after restart and reader errors stay in Downloads", async () => {
  const f = fixture();
  try {
    for (const [filename, mime] of [["notes.PDF", "application/octet-stream"], ["paper", "application/pdf"]] as const) {
      const item = f.download(filename, mime);
      const file = item.getSavePath();
      const id = f.store.snapshot().items[0]!.id;
      const opened: string[] = [];
      const openPdf = async (target: string) => { opened.push(target); return true; };
      fs.writeFileSync(file, "%PDF-1.7");
      assert.equal((await f.store.command({ type: "open", id }, openPdf)).ok, false);
      item.emit("done", {}, "completed");
      const restored = new BrowserDownloads(f.dir, f.files);
      assert.deepEqual(await restored.command({ type: "open", id }, openPdf), { ok: true });
      assert.deepEqual(opened, [file]);
      const failure = await restored.command({ type: "open", id }, async () => { throw new Error("offline"); });
      assert.equal(failure.ok, false);
      assert.match(failure.error!, /open this PDF in Breadboard/);
      await restored.command({ type: "show", id }, openPdf);
      assert.equal(f.shown.at(-1), file);
      fs.unlinkSync(file);
      assert.match((await restored.command({ type: "open", id }, openPdf)).error!, /moved or deleted/);
      assert.deepEqual(opened, [file]);
    }
    assert.deepEqual(f.opened, []);
  } finally { f.cleanup(); }
});

test("shutdown cancellation remains distinct from an explicit user cancellation", () => {
  const f = fixture();
  try {
    const item = f.download();
    f.store.prepareForQuit();
    item.emit("done", {}, "cancelled");
    const restarted = new BrowserDownloads(f.dir, f.files);
    assert.equal(restarted.snapshot().items[0]!.state, "interrupted");
    assert.equal(restarted.snapshot().items[0]!.active, false);
  } finally { f.cleanup(); }
});

test("unreadable download history is preserved and reports a save error", async () => {
  const f = fixture();
  try {
    const file = path.join(f.dir, BROWSER_DOWNLOADS_FILE);
    fs.writeFileSync(file, '{"version":1,"items":');
    const store = new BrowserDownloads(f.dir, f.files);
    assert.match(store.snapshot().error!, /Couldn’t load/);
    assert.equal((await store.command({ type: "clear" })).ok, false);
    assert.equal(fs.readFileSync(file, "utf8"), '{"version":1,"items":');
  } finally { f.cleanup(); }
});

test("download bridge forwards bounded actions by ID, never a renderer-supplied file path", async () => {
  for (const value of [null, {}, { type: "open", path: "C:/file.exe" }, { type: "remove", id: "" }, { type: "delete", id: "known" }]) {
    assert.equal(isBrowserDownloadCommand(value), false);
  }
  assert.equal(isBrowserDownloadCommand({ type: "clear" }), true);
  const calls: unknown[][] = [];
  const api = createDesktopApi({ on: () => {}, invoke: async (channel, ...args) => {
    calls.push([channel, ...args]);
    return channel === IPC_CHANNELS.getBrowserDownloads ? { items: [], error: null } : { ok: true };
  } });
  assert.deepEqual(await api.getBrowserDownloads(), { items: [], error: null });
  await api.getBrowserDownloads("toolbar");
  await api.getBrowserDownloads("popover");
  assert.deepEqual(await api.browserDownloadCommand({ type: "show", id: "known" }), { ok: true });
  assert.deepEqual(calls, [[IPC_CHANNELS.getBrowserDownloads], [IPC_CHANNELS.getBrowserDownloads, "toolbar"],
    [IPC_CHANNELS.getBrowserDownloads, "popover"], [IPC_CHANNELS.browserDownloadCommand, { type: "show", id: "known" }]]);
});
