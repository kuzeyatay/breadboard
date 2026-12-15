import test from "node:test";
import assert from "node:assert/strict";
import { GardenWorkspaceSelection } from "../src/lib/garden-workspace-selection.ts";

const first = { id: 11, user_id: 17, slug: "first", name: "First", isOwner: true, visibility: "private",
  chat_accessible: false, fork_allowed: true };
const second = { ...first, id: 22, slug: "second", name: "Second" };
function pane() {
  const selection = new GardenWorkspaceSelection(first.user_id);
  const changes = [];
  return { selection, changes, select: (row, lookup = async () => row) =>
    selection.select(row.slug, row.id, lookup, workspace => changes.push(workspace), () => changes.push(null)) };
}

test("fresh owner checks include repeated visits and retain only the selected workspace metadata", async () => {
  const { select, changes } = pane();
  const calls = [];
  const lookup = async (slug, signal) => {
    assert(!signal.aborted);
    calls.push(slug);
    return { ...first, name: "Renamed", private_extra_field: "must not escape" };
  };
  assert(await select(first, lookup));
  assert(await select(first, lookup));
  assert.deepEqual(calls, ["first", "first"]);
  assert.deepEqual(changes[1], { viewerUserId: 17, gardenId: 11, clusterSlug: "first", clusterName: "Renamed",
    isOwner: true, clusterVisibility: "private", chatAccessible: false, forkAllowed: true });
});

test("cancel a superseded A to B to A switch even if B ignores abort or fails late", async () => {
  for (const fail of [false, true]) {
    const { select, changes } = pane();
    const later = Promise.withResolvers();
    let pendingSignal;
    await select(first);
    const slow = select(second, (_, signal) => { pendingSignal = signal; return later.promise; });
    assert(await select(first));
    assert(pendingSignal.aborted);
    if (fail) later.reject(Error("late")); else later.resolve(second);
    assert.equal(await slow, false);
    assert.deepEqual(changes.map(item => item.gardenId), [11, 11]);
  }
});

test("account, sharing, identity, login and network changes clear the selection", async () => {
  const { select, changes } = pane();
  for (const problem of [{ user_id: 12 }, { slug: "different" }, { id: 12 }, { id: -1 }, { name: "" },
    { isOwner: false }, { visibility: "organization" }, { visibility: "public" }, { chat_accessible: "0" },
    { fork_allowed: 1 }]) {
    await select(first);
    await assert.rejects(select(first, async () => ({ ...first, ...problem })), /access or identity/);
    assert.equal(changes.at(-1), null);
  }
  for (const failure of [async () => null, async () => { throw Error("offline"); }]) {
    await assert.rejects(select(first, failure));
    assert.equal(changes.at(-1), null);
  }
  assert.throws(() => new GardenWorkspaceSelection(0));
  let requested = false;
  await assert.rejects(select({ ...first, slug: "../first" }, () => { requested = true; }), /Invalid/);
  assert(!requested);
});

test("closing one pane prevents late and future updates without changing the other pane", async () => {
  const a = pane(), b = pane();
  const later = Promise.withResolvers();
  const wait = a.select(first, () => later.promise);
  assert(await b.select(first));
  a.selection.dispose();
  later.resolve(first);
  assert.equal(await wait, false);
  assert.equal(await a.select(second), false);
  assert(await b.select(second));
  assert.deepEqual(a.changes, []);
  assert.deepEqual(b.changes.map(v => v.gardenId), [11, 22]);
});
