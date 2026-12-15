import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { GardenReadingPane } from "../src/lib/garden-files/reading-pane.ts";

// Use the exact pilot controller and real reader. Replace only the UI surface
// so revocation, stale responses and eviction need no window or GPU.
const helper = readFileSync(new URL("./helpers/garden-pane.tsx", import.meta.url), "utf8");
const controller = helper.slice(helper.indexOf("function retainedViews("), helper.indexOf("const retained = location.hash"));
const retainedViews = new Function(stripTypeScriptTypes(controller) + "\nreturn retainedViews;")();

function response(id, { revision = 1, owner = 1, text = id, unchanged = false, viewer = "text" } = {}) {
  const file = { id, revision, version: 1, name: id + ".txt", path: id + ".txt", gardenId: "demo",
    canEdit: true, kind: "file", visibility: "private", capabilities: { viewer } };
  return Response.json({ file, reading: unchanged ? { owner, unchanged } : { owner, text } });
}

function fixture(t, layered = false) {
  const reader = new GardenReadingPane(1, "demo");
  const requests = [], mounted = new Set();
  const pane = retainedViews(reader, model => {
    const host = {
      style: { visibility: "hidden", pointerEvents: "none", willChange: "", opacity: "" },
      inert: true, ariaHidden: "true",
      getAttribute(key) { assert.equal(key, "aria-hidden"); return this.ariaHidden; },
    };
    const view = {
      holder: { model }, host,
      get visible() { return host.style.visibility === "visible" && host.style.opacity !== "0"; },
      get inert() { return host.inert; },
      show() {
        assert.ok(mounted.has(view));
        assert.equal([...mounted].some(item => item !== view && item.visible), false);
        host.style.visibility = "visible";
        host.style.pointerEvents = "auto";
        host.ariaHidden = null;
        host.inert = false;
      },
      hide(keepPainted = false) {
        host.style.visibility = keepPainted ? "visible" : "hidden";
        host.style.pointerEvents = "none";
        host.ariaHidden = "true";
        host.inert = true;
      },
      dispose() { assert.ok(mounted.delete(view)); },
    };
    mounted.add(view);
    return view;
  }, layered);
  let serve = (id, init) => response(id, { unchanged: Boolean(init.headers["x-breadboard-read-version"]) });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(init);
    return serve(url.split("/").pop(), init);
  });
  return { pane, mounted, reader, requests, route(fn) { serve = fn; } };
}

test("the layered arm hints only two views and never exposes a hidden target before verification", async t => {
  const { pane, requests, route, mounted } = fixture(t, true);
  const a = await pane.open("a");
  assert.equal(pane.layerHints, 1);
  const b = await pane.open("b");
  const c = await pane.open("c");
  assert.equal(pane.layerHints, 2);
  assert.equal(a.host.style.willChange, "");
  assert.equal(a.host.style.visibility, "hidden");
  assert.equal(b.host.style.willChange, "opacity");
  assert.equal(b.host.style.opacity, "0");
  assert.equal(b.host.style.pointerEvents, "none");
  assert.equal(b.host.ariaHidden, "true");
  assert.equal(b.inert, true);
  const gate = Promise.withResolvers();
  route(() => gate.promise);
  const pending = pane.open("b");
  assert.equal(pane.active, undefined);
  assert.equal(c.visible, true);
  assert.equal(c.inert, true);
  assert.equal(b.visible, false);
  assert.equal(requests[3].headers["x-breadboard-read-version"], "1/1");
  gate.resolve(response("b", { unchanged: true }));
  assert.equal(await pending, b);
  assert.equal(b.visible, true);
  assert.equal(b.inert, false);
  assert.equal(c.host.style.opacity, "0");
  route(id => response(id, { owner: 2 }));
  await assert.rejects(pane.open("c"));
  assert.equal(mounted.size, 0);
  assert.equal(pane.layerHints, 0);
});

test("layering leaves the retained control alone and rejects an interactive background host", async t => {
  const control = fixture(t);
  const first = await control.pane.open("a");
  await control.pane.open("b");
  assert.equal(control.pane.layerHints, undefined);
  assert.equal(first.host.style.willChange, "");
  assert.equal(first.host.style.visibility, "hidden");
  const { pane, mounted } = fixture(t, true);
  const a = await pane.open("a");
  await pane.open("b");
  a.host.inert = false;
  await assert.rejects(pane.open("c"), /Interactive inactive view/);
  assert.equal(mounted.size, 0);
});

test("return requires fresh authorization, preserves the same view and replaces a changed revision", async t => {
  const { pane, requests, mounted, route } = fixture(t);
  const a = await pane.open("a");
  a.holder.model.top = 130;
  const b = await pane.open("b");
  assert.equal(a.visible, false);
  assert.equal(await pane.open("a"), a);
  assert.equal(a.holder.model.top, 130);
  assert.equal(b.visible, false);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].headers["x-breadboard-read-owner"], "1");
  assert.equal(requests[2].headers["x-breadboard-read-version"], "1/1");
  route(id => response(id, { revision: 2, text: "replacement" }));
  const replacement = await pane.open("a");
  assert.notEqual(replacement, a);
  assert.equal(replacement.holder.model.top, 0);
  assert.equal(mounted.has(a), false);
  assert.equal(pane.size, 2);
});

test("the retained views follow the reader's access order and byte evictions", async t => {
  const { pane, reader, mounted, route } = fixture(t);
  for (let i = 0; i < 8; i++) await pane.open(String(i));
  const recent = await pane.open("0");
  await pane.open("8");
  assert.equal(mounted.size, 8);
  assert.ok(mounted.has(recent));
  assert.ok(![...mounted].some(view => view.holder.model.file.id === "1"));
  route(id => response(id, { text: "x".repeat(256 * 1024) }));
  for (const id of ["9", "10", "11"]) await pane.open(id);
  assert.deepEqual([...mounted].map(view => view.holder.model.file.id), ["10", "11"]);
  assert.equal(reader.textBytes, 1024 * 1024);
});

test("an obsolete completion cannot uncover a hidden view or wipe the current one", async t => {
  const { pane, requests, route } = fixture(t);
  const a = await pane.open("a");
  const late = Promise.withResolvers();
  route(id => id === "b" ? late.promise : response(id));
  const stale = pane.open("b");
  assert.equal(a.visible, true);
  assert.equal(a.inert, true);
  assert.equal(pane.active, undefined);
  const current = await pane.open("c");
  assert.equal(a.visible, false);
  assert.equal(current.inert, false);
  assert.ok(requests[1].signal.aborted);
  late.resolve(response("b"));
  assert.equal(await stale, null);
  assert.equal(pane.active, current);
  assert.equal(current.visible, true);
});

test("returning to the outgoing file never exposes it before fresh authorization", async t => {
  const { pane, route } = fixture(t);
  const a = await pane.open("a");
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  route(id => id === "b" ? first.promise : second.promise);
  const toB = pane.open("b");
  assert.ok(a.visible && a.inert);
  const toA = pane.open("a");
  assert.ok(!a.visible && a.inert);
  second.resolve(response("a", { unchanged: true }));
  assert.equal(await toA, a);
  first.resolve(response("b"));
  assert.equal(await toB, null);
  assert.ok(a.visible && !a.inert);
});

test("owner, type, freshness and network failures remove all mounted and cached private text", async t => {
  for (const bad of [() => response("a", { owner: 2 }), () => response("a", { viewer: "pdf" }),
    () => response("a", { revision: 2, unchanged: true }), () => response("a", { text: "inconsistent" }),
    () => Response.json({}, { status: 403 }), () => { throw Error("offline"); }]) {
    const { pane, reader, mounted, route } = fixture(t);
    await pane.open("a");
    await pane.open("b");
    route(bad);
    await assert.rejects(pane.open("a"));
    assert.equal(pane.active, undefined);
    assert.equal(reader.size, 0);
    assert.equal(mounted.size, 0);
  }
});
