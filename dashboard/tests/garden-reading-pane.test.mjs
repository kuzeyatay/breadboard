import test from "node:test";
import assert from "node:assert/strict";
import { GardenReadingPane } from "../src/lib/garden-files/reading-pane.ts";

function file(id, revision = 1) {
  return { id, revision, version: 1, gardenId: "demo", canEdit: true, kind: "file",
    visibility: "private", capabilities: { viewer: "text" } };
}

function body(id, text = id, revision = 1) {
  return Response.json({ file: file(id, revision), reading: { owner: 7, text } });
}

function hit(id, revision = 1) {
  return Response.json({ file: file(id, revision), reading: { owner: 7, unchanged: true } });
}

test("a late B cannot replace A and a late A cannot reappear after closure", async t => {
  const pane = new GardenReadingPane(7, "demo");
  const pending = [];
  t.mock.method(globalThis, "fetch", (url, init) => new Promise(resolve => pending.push({ resolve, url, init })));
  const a = pane.open("a");
  pending[0].resolve(body("a"));
  (await a).model.top = 85;
  const b = pane.open("b"), back = pane.open("a");
  assert(pending[1].init.signal.aborted);
  assert.equal(pending[2].init.cache, "no-store");
  assert.equal(pending[2].init.headers["x-breadboard-read-owner"], "7");
  assert.equal(pending[2].init.headers["x-breadboard-read-version"], "1/1");
  pending[2].resolve(hit("a"));
  assert.equal((await back).model.top, 85);
  pending[1].resolve(body("b"));
  assert.equal(await b, null);
  const closed = pane.open("a");
  pane.clear();
  pending[3].resolve(hit("a"));
  assert.equal(await closed, null);
  assert.equal(pane.size, 0);
});

test("revision, identity, revocation and transport failures fail closed", async t => {
  const pane = new GardenReadingPane(7, "demo");
  let next;
  t.mock.method(globalThis, "fetch", () => next());
  for (const bad of [() => hit("a", 3), () => hit("b"), () => body("b"),
    () => Response.json({ file: file("a"), reading: { owner: 99, unchanged: true } }),
    () => Response.json({ file: { ...file("a"), visibility:"garden" }, reading: { owner:7, text:"a" } }),
    () => Response.json({}, {status:403}), () => { throw Error("offline"); }]) {
    next = () => body("a");
    await pane.open("a");
    next = bad;
    await assert.rejects(pane.open("a"));
    assert.equal(pane.textBytes, 0);
  }
  next = () => Response.json({ file: file("a") });
  assert.equal((await pane.open("a")).model, undefined);
  assert.equal(pane.size, 0);
});

test("two panes preserve independent positions and reload changed content at the top", async t => {
  const a = new GardenReadingPane(7, "demo"), b = new GardenReadingPane(7, "demo");
  let changed = false;
  t.mock.method(globalThis, "fetch", (url, init) => changed ? body("a", "new", 2)
    : init.headers["x-breadboard-read-version"] ? hit("a") : body("a"));
  (await a.open("a")).model.top = 90;
  (await b.open("a")).model.top = 7;
  assert.equal((await a.open("a")).model.top, 90);
  assert.equal((await b.open("a")).model.top, 7);
  changed = true;
  const current = await a.open("a");
  assert.equal(current.model.text, "new");
  assert.equal(current.model.top, 0);
  a.invalidate("a");
  assert.equal(a.size, 0);
  assert.equal(b.size, 1);
});

test("the model budget is bounded by both text size and count", async t => {
  const pane = new GardenReadingPane(7, "demo");
  let size = 1;
  t.mock.method(globalThis, "fetch", url => body(url.split("/").pop(), "x".repeat(size)));
  for (let i = 0; i < 10; i++) await pane.open(String(i));
  assert.equal(pane.size, 8);
  size = 256 * 1024;
  for (let i = 0; i < 3; i++) await pane.open(String(i));
  assert.equal(pane.textBytes, 1024 * 1024);
  assert.equal(pane.size, 2);
});
