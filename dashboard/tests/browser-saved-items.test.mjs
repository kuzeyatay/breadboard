import test from "node:test";
import assert from "node:assert/strict";
import { loadSavedBrowserItems, restoreBrowserItems, saveBrowserItems } from "../src/app/browser/browser-saved-items.ts";

const item = { title: "Example", url: "https://example.com/", iconUrl: "https://example.com/favicon.ico" };
const normalize = (value) => Array.isArray(value) ? value : [];
function cache(initial = null) {
  let value = initial;
  return { getItem: () => value, setItem: (_key, next) => { value = next; } };
}

test("desktop restores parse only the authoritative list, retaining the original fallback on failure", async () => {
  const cached = JSON.stringify([item]);
  const storage = cache(cached);
  const pages = [];
  const options = { key: "sites", desktop: true, storage,
    normalize: value => { pages.push(value); return normalize(value); },
    control: { read: async () => [], write: async () => true },
  };
  assert.deepEqual(await loadSavedBrowserItems(options), []);
  assert.deepEqual(pages, [[]]);
  storage.setItem("sites", cached);
  options.control.read = async () => {
    storage.setItem("sites", "[]");
    throw new Error("unavailable");
  };
  assert.deepEqual(await loadSavedBrowserItems(options), [item]);
  assert.deepEqual(pages, [[], [item]]);
  storage.setItem("sites", "malformed");
  assert.deepEqual(await loadSavedBrowserItems(options), []);
});

test("shared restores coalesce a focus, respect owner and route a newer event past a slow one", async () => {
  const reads = [];
  const options = { key: "sites:me", normalize, desktop: true, storage: cache(), control: {
    read: () => { const { promise, resolve } = Promise.withResolvers(); reads.push(resolve); return promise; },
    write: async () => true,
  } };
  const focus = new Event("focus");
  const panes = Array.from({ length: 50 }, () => restoreBrowserItems({ ...options }, focus));
  const other = restoreBrowserItems({ ...options, key: "sites:other" }, focus);
  const change = new Event("storage");
  const fresh = restoreBrowserItems(options, change);
  assert.equal(reads.length, 3);
  reads[0]([]);
  reads[1]([]);
  await Promise.all([...panes, other]);
  // Finishing the stale request must not invalidate a second request.
  assert.equal(restoreBrowserItems(options, change), fresh);
  await saveBrowserItems(options, [item]);
  const after = restoreBrowserItems(options, change);
  assert.notEqual(after, fresh);
  assert.equal(reads.length, 4);
  reads[3]([item]);
  assert.deepEqual(await after, [item]);
  reads[2]([]);
  assert.deepEqual(await fresh, []);
  assert.deepEqual(JSON.parse(options.storage.getItem()), [item]);
});

test("a superseded empty read cannot migrate stale renderer data over a newer save", async () => {
  const slow = Promise.withResolvers();
  const writes = [];
  const options = { key: "sites:legacy", normalize, desktop: true, storage: cache(JSON.stringify([item])), control: {
    read: () => slow.promise,
    write: async items => { writes.push(items); return true; },
  } };
  const old = restoreBrowserItems(options);
  await saveBrowserItems(options, []);
  slow.resolve(null);
  await old;
  assert.deepEqual(writes, [[]]);
  assert.equal(options.storage.getItem(), "[]");
});

test("a failed shared restore releases its slot for retry", async () => {
  let attempts = 0;
  const options = { key: "sites", normalize, desktop: true, storage: cache(), control: {
    read: async () => { if (!attempts++) throw Error("offline"); return [item]; },
  } };
  const first = restoreBrowserItems(options);
  assert.equal(first, restoreBrowserItems(options));
  await assert.rejects(first, /Couldn’t load/);
  assert.deepEqual(await restoreBrowserItems(options), [item]);
  assert.equal(attempts, 2);
});

test("saved sites restore from disk with a completely fresh origin cache", async () => {
  let disk = null;
  const control = { read: async () => disk, write: async (items) => { disk = structuredClone(items); return true; } };
  const initial = { key: "sites", normalize, desktop: true, storage: cache(), control };
  await saveBrowserItems(initial, [item]);
  const freshOrigin = { ...initial, storage: cache() };
  assert.deepEqual(await loadSavedBrowserItems(freshOrigin), [item]);
  await saveBrowserItems(freshOrigin, []);
  assert.deepEqual(await loadSavedBrowserItems({ ...initial, storage: cache(JSON.stringify([item])) }), []);
});

test("legacy sites migrate once and never replace an existing disk collection", async () => {
  let disk = null;
  let writes = 0;
  const options = {
    key: "sites", normalize, desktop: true, storage: cache(JSON.stringify([item])),
    control: { read: async () => disk, write: async (items) => { disk = items; writes++; return true; } },
  };
  assert.deepEqual(await loadSavedBrowserItems(options), [item]);
  assert.equal(writes, 1);
  options.storage = cache(JSON.stringify([{ ...item, title: "Stale renderer copy" }]));
  assert.deepEqual(await loadSavedBrowserItems(options), [item]);
  assert.equal(writes, 1);
});

test("empty startup cache does not initialize or erase disk state", async () => {
  let writes = 0;
  await loadSavedBrowserItems({ key: "sites", normalize, desktop: true, storage: cache(), control: {
    read: async () => null, write: async () => { writes++; return true; },
  } });
  assert.equal(writes, 0);
});

test("blocked localStorage cannot prevent a native read, migration, or save", async () => {
  const storage = { getItem: () => { throw new Error("Blocked"); }, setItem: () => { throw new Error("Quota"); } };
  let disk = [item];
  const options = { key: "sites", normalize, desktop: true, storage, control: {
    read: async () => disk, write: async (items) => { disk = items; return true; },
  } };
  assert.deepEqual(await loadSavedBrowserItems(options), [item]);
  assert.deepEqual(await saveBrowserItems(options, []), []);
  options.storage = { getItem: () => JSON.stringify([item]), setItem: storage.setItem };
  disk = null;
  assert.deepEqual(await loadSavedBrowserItems(options), [item]);
  assert.deepEqual(disk, [item]);
});

test("rejected saves keep the previous cached and durable collection", async () => {
  const storage = cache(JSON.stringify([item]));
  const options = { key: "sites", normalize, desktop: true, storage, control: {
    read: async () => [item], write: async () => false,
  } };
  await assert.rejects(saveBrowserItems(options, []), /Couldn’t save/);
  assert.deepEqual(JSON.parse(storage.getItem()), [item]);
  const unavailable = { ...options.control, read: async () => { throw new Error("Unavailable"); } };
  // A failed re-read keeps the synced list it already has instead of an error banner.
  assert.deepEqual(await loadSavedBrowserItems({ ...options, control: unavailable }), [item]);
  // With nothing cached there is nothing to show, so the failure surfaces.
  await assert.rejects(loadSavedBrowserItems({ ...options, storage: cache(null), control: unavailable }), /Couldn’t load/);
});

test("an older desktop cannot falsely report an origin-only save as durable", async () => {
  const options = { key: "sites", normalize, desktop: true, storage: cache(), control: null };
  await assert.rejects(saveBrowserItems(options, [item]), /Restart Breadboard/);
  await assert.rejects(loadSavedBrowserItems(options), /Restart Breadboard/);
  const web = { ...options, desktop: false };
  await saveBrowserItems(web, [item]);
  assert.deepEqual(await loadSavedBrowserItems(web), [item]);
});
