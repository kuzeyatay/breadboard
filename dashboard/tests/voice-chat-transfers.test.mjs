import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { connectVoiceChat, createVoiceChatHost } from "../src/lib/speech/voice-chat-link.ts";

function open(t, initial) {
  const host = createVoiceChatHost(initial, () => assert.fail("Unexpected turn"));
  t.after(() => host.close());
  return host;
}

function listen(t, key) {
  let next = Promise.withResolvers();
  let snapshots = 0;
  const closed = Promise.withResolvers();
  const link = connectVoiceChat(key, snapshot => {
    snapshots++;
    next.resolve(snapshot);
  }, () => closed.resolve());
  t.after(() => link.close());
  return {
    link, closed: closed.promise, count: () => snapshots,
    async read() {
      const result = await next.promise;
      next = Promise.withResolvers();
      return result;
    },
  };
}

const start = { busy: false, messages: Array.from({ length: 100 }, (_, i) =>
  ({ id: String(i), content: "entry " + i, role: i % 2 ? "assistant" : "user" })) };

test("detached voice transfers only changed messages and always keeps the current controls", { timeout: 10000 }, async t => {
  const frames = [];
  const post = BroadcastChannel.prototype.postMessage;
  t.mock.method(BroadcastChannel.prototype, "postMessage", function (message) {
    if (message.snapshot) frames.push([message.type, message.snapshot.messages.length]);
    return post.call(this, message);
  });
  const host = open(t, start);
  const view = listen(t, host.key);
  let snapshot = await view.read();
  assert.deepEqual(snapshot, start);
  let text = "";
  for (let i = 0; i < 500; i++) {
    text += "🍞 a";
    const turn = { ...start, busy: true, messages: [...start.messages, {
      id: "m", role: "assistant", content: "", voiceStream: { text, segment: 0 },
    }] };
    const previous = snapshot;
    host.update(turn);
    host.update(turn);
    snapshot = await view.read();
    assert.equal(snapshot.messages[0], previous.messages[0]);
    assert.deepEqual(snapshot.messages.at(-1), turn.messages.at(-1));
  }
  assert.equal(view.count(), 501);
  assert.deepEqual(frames[0], ["snapshot", 100]);
  assert(frames.slice(1).every(([type, count]) => type === "message-tail" && count === 1));
  const permission = { requestId: "a", description: "Open note", allowSession: true };
  const shorter = { ...start, busy: true, permission, messages: start.messages.slice(0, 95) };
  host.update(shorter);
  assert.deepEqual(await view.read(), shorter);
  assert.deepEqual(frames.at(-1), ["message-tail", 0]);
  const edited = { ...shorter, messages: [...shorter.messages], permission: null,
    clarification: { requestId: "b", question: "Which?" } };
  edited.messages[3] = { ...edited.messages[3], content: "correction" };
  host.update(edited);
  assert.deepEqual(await view.read(), edited);
  assert.deepEqual(frames.at(-1), ["message-tail", 92]);
  const other = listen(t, host.key);
  assert.deepEqual(await other.read(), edited);
  await view.closed;
  assert.deepEqual(frames.at(-1), ["snapshot", 95]);
  host.update({ messages: [], busy: false });
  assert.deepEqual(await other.read(), { messages: [], busy: false });
});

test("a missed revision requests a complete transcript before applying another voice update", { timeout: 5000 }, async t => {
  const post = BroadcastChannel.prototype.postMessage;
  let sent = 0;
  t.mock.method(BroadcastChannel.prototype, "postMessage", function (message) {
    if (message.type === "message-tail" && ++sent === 1) return;
    return post.call(this, message);
  });
  const host = open(t, start);
  const view = listen(t, host.key);
  await view.read();
  const edited = [...start.messages];
  edited[2] = { ...edited[2], content: "changed earlier" };
  host.update({ ...start, messages: edited });
  const final = { ...start, messages: [...edited, { role: "assistant", content: "after" }] };
  host.update(final);
  assert.deepEqual(await view.read(), final);
  assert.equal(sent, 2);
  assert.equal(view.count(), 2);
});

test("older voice windows and older hosts can exchange full snapshots", { timeout: 5000 }, async t => {
  const host = open(t, start);
  const olderView = new BroadcastChannel("breadboard:voice-chat:" + host.key);
  t.after(() => olderView.close());
  const client = crypto.randomUUID();
  olderView.postMessage({ type: "connect", client });
  assert.deepEqual((await once(olderView, "message"))[0].data, { type: "snapshot", client, snapshot: start });
  const changed = { ...start, busy: true };
  host.update(changed);
  assert.deepEqual((await once(olderView, "message"))[0].data, { type: "snapshot", client, snapshot: changed });

  const key = crypto.randomUUID();
  const olderHost = new BroadcastChannel("breadboard:voice-chat:" + key);
  t.after(() => olderHost.close());
  const view = listen(t, key);
  const request = (await once(olderHost, "message"))[0].data;
  for (const snapshot of [start, changed]) {
    olderHost.postMessage({ type: "snapshot", client: request.client, snapshot });
    assert.deepEqual(await view.read(), snapshot);
  }
});
