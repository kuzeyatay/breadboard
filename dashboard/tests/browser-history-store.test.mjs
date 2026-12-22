import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { browserHistoryStore } from "../src/app/browser/browser-history-store.ts";
import { browserHistoryRows, filterBrowserHistory } from "../src/app/browser/browser-history.ts";

function fixture(t) {
  const reads = [], changes = new Set();
  const target = new EventTarget();
  target.breadboardDesktop = {
    getBrowserHistory: scope => new Promise((resolve, reject) => reads.push({ scope, resolve, reject })),
    onBrowserHistoryChanged(listener) {
      changes.add(listener);
      return () => changes.delete(listener);
    },
    browserHistoryCommand: async () => true,
  };
  globalThis.window = target;
  t.after(() => { delete globalThis.window; });
  return {
    target, reads, changes, store: browserHistoryStore(),
    change() { for (const listener of changes) listener(); },
    focus() { target.dispatchEvent(new Event("focus")); },
    async answer(items) { reads.shift().resolve({ items, error: null }); await setImmediate(); },
  };
}

const item = (id, visitedAt = id) => ({ title: "Visit " + id, url: "https://example.test/" + id, visitedAt });

test("Terminal suggestions release their subscription without shortening a history panel", async t => {
  const f = fixture(t);
  const suggestions = browserHistoryStore("suggestions");
  assert.notEqual(suggestions, f.store);
  assert.equal(browserHistoryStore("suggestions"), suggestions);
  const closePanel = f.store.subscribe(() => {});
  const blur = suggestions.subscribe(() => {});
  assert.deepEqual(f.reads.map(r => r.scope), [undefined, "suggestions"]);
  const items = Array.from({ length: 720 }, (_, index) => item(index));
  await f.answer(items);
  await f.answer(items.slice(0, 500));
  assert.equal(suggestions.getSnapshot().items.length, 500);
  assert.equal(f.store.getSnapshot().items.length, 720);
  blur();
  assert.equal(suggestions.getSnapshot().items.length, 0);
  f.change();
  assert.deepEqual(f.reads.map(r => r.scope), [undefined]);
  closePanel();
});

test("a burst across many turns allows one replacement read and coalesces further changes", async t => {
  const f = fixture(t);
  const seen = [];
  const stop = f.store.subscribe(() => seen.push(f.store.getSnapshot().items));
  for (let i = 0; i < 50; i++) {
    f.change();
    await setImmediate();
  }
  assert.equal(f.reads.length, 2);
  const stalled = f.reads.shift();
  await f.answer([item(2)]);
  assert.deepEqual(seen, []);
  assert.equal(f.reads.length, 1);
  await f.answer([item(3)]);
  stalled.resolve({ items: [item(1)], error: null });
  await setImmediate();
  assert.deepEqual(seen, [[item(3)]]);
  assert.equal(f.reads.length, 0);
  stop();
});

test("large history is read and indexed once across panes, with searches and filters kept local", async t => {
  const f = fixture(t);
  const stores = Array.from({ length: 12 }, browserHistoryStore);
  const panes = stores.map(store => store.subscribe(() => {}));
  assert.equal(f.changes.size, 1);
  assert.equal(f.reads.length, 1);
  const pages = Array.from({ length: 5_000 }, (_, i) => item(i + 1));
  pages[0].url = "https://www.google.com/search?q=existing";
  await f.answer(pages);
  const snapshot = f.store.getSnapshot();
  const rows = browserHistoryRows(snapshot.items, []);
  for (const store of stores) {
    assert.equal(store.getSnapshot(), snapshot);
    assert.equal(browserHistoryRows(store.getSnapshot().items, []), rows);
    assert.equal(filterBrowserHistory(rows, "  "), rows);
  }
  assert.equal(browserHistoryRows(pages, ["existing", "private query"]).length, pages.length + 1);
  assert.equal(browserHistoryRows(pages, []).length, pages.length);
  assert.equal(filterBrowserHistory(rows, "/5000").length, 1);
  f.focus();
  assert.equal(f.reads.length, 1);
  await f.answer(structuredClone(pages));
  assert.equal(f.store.getSnapshot(), snapshot, "unchanged IPC replies preserve row identity");
  f.change();
  assert.equal(f.reads.length, 1);
  await f.answer([item(1, 200), ...pages.slice(1)]);
  assert.notEqual(f.store.getSnapshot(), snapshot);
  for (const stop of panes) stop();
  assert.equal(f.changes.size, 0);
  f.focus();
  assert.equal(f.reads.length, 0);
  assert.equal(f.store.getSnapshot().ready, false);
});

test("changes during a read queue one fresh read and never publish stale history", async t => {
  const f = fixture(t);
  const seen = [];
  const stop = f.store.subscribe(() => seen.push(f.store.getSnapshot().items));
  f.change(); f.change(); f.focus();
  assert.equal(f.reads.length, 1);
  await f.answer([item(1)]);
  assert.deepEqual(seen, []);
  assert.equal(f.reads.length, 1);
  f.change();
  await f.answer([item(2)]);
  assert.deepEqual(seen, []);
  await f.answer([]);
  assert.deepEqual(seen, [[]]);
  stop();
});

test("a stalled read cannot block its replacement, even when its reply arrives last", async t => {
  const f = fixture(t);
  const stop = f.store.subscribe(() => {});
  const stalled = f.reads.shift();
  f.change(); f.change(); f.change();
  await setImmediate();
  assert.equal(f.reads.length, 1);
  await f.answer([item(2)]);
  assert.deepEqual(f.store.getSnapshot().items, [item(2)]);
  stalled.resolve({ items: [item(1)], error: null });
  await setImmediate();
  assert.deepEqual(f.store.getSnapshot().items, [item(2)]);
  stop();
});

test("unsubscribing during a read invalidates it even after reconnecting to the same preload", async t => {
  const f = fixture(t);
  const stop = f.store.subscribe(() => {});
  stop();
  const second = f.store.subscribe(() => {});
  assert.equal(f.reads.length, 2);
  await f.answer([item(1)]);
  assert.equal(f.store.getSnapshot().ready, false);
  await f.answer([item(2)]);
  assert.deepEqual(f.store.getSnapshot().items, [item(2)]);
  second();
});

test("a replacement preload cannot inherit another bridge's data or receive its commands", async t => {
  const first = fixture(t);
  const stop = first.store.subscribe(() => {});
  await first.answer([item(1)]);
  first.focus();
  const second = fixture(t);
  assert.notEqual(second.store, first.store);
  const release = second.store.subscribe(() => {});
  assert.deepEqual(second.store.getSnapshot().items, []);
  await second.answer([item(2)]);
  await first.answer([item(3)]);
  assert.deepEqual(first.store.getSnapshot().items, []);
  assert.deepEqual(second.store.getSnapshot().items, [item(2)]);
  assert.equal(await first.store.command({ type: "clear" }), false);
  assert.equal(second.reads.length, 0);
  release(); stop();
});

test("the desktop's change notification and command reply share one history read", async t => {
  const f = fixture(t);
  const stop = f.store.subscribe(() => {});
  await f.answer([item(1), item(2)]);
  f.target.breadboardDesktop.browserHistoryCommand = async () => { f.change(); return true; };
  assert.equal(await f.store.command({ type: "remove", url: item(1).url }), true);
  await setImmediate();
  assert.equal(f.reads.length, 1);
  await f.answer([item(2)]);
  assert.deepEqual(f.store.getSnapshot().items, [item(2)]);
  stop();
});

test("failed refreshes and edits preserve the last good list until a retry or successful clear", async t => {
  const f = fixture(t);
  const stop = f.store.subscribe(() => {});
  await f.answer([item(1)]);
  f.focus();
  f.reads.shift().reject(new Error("offline"));
  await setImmediate();
  assert.match(f.store.getSnapshot().error, /load browser history/);
  assert.deepEqual(f.store.getSnapshot().items, [item(1)]);
  const retry = f.store.retry();
  await f.answer([item(1)]);
  await retry;
  assert.equal(f.store.getSnapshot().error, null);
  f.target.breadboardDesktop.browserHistoryCommand = async () => false;
  assert.equal(await f.store.command({ type: "remove", url: item(1).url }), false);
  assert.match(f.store.getSnapshot().error, /update browser history/);
  assert.deepEqual(f.store.getSnapshot().items, [item(1)]);
  f.target.breadboardDesktop.browserHistoryCommand = async () => true;
  assert.equal(await f.store.command({ type: "clear" }), true);
  await f.answer([]);
  assert.deepEqual(f.store.getSnapshot(), { items: [], ready: true, error: null });
  stop();
});
