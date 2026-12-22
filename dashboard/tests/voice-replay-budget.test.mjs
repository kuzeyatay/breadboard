import test from "node:test";
import assert from "node:assert/strict";
import { acquireDetachedEventPump } from "../src/lib/hermes/detached-event-pump.ts";
import { encodeSseEvent } from "../src/lib/hermes/events.ts";

const encoder = new TextEncoder();
const encode = (event) => encoder.encode(encodeSseEvent(event));
function start(t) {
  const wait = Promise.withResolvers();
  let sink;
  const pump = acquireDetachedEventPump(crypto.randomUUID(), async (driver) => {
    sink = driver;
    await wait.promise;
  });
  t.after(async () => { wait.resolve(); await pump.settled(); });
  const reply = (signal = new AbortController().signal) => pump.response(signal, {});
  const voice = (text, segment = 0, message = "m") => {
    const frame = encode({ type: "assistant.voice.delta", sessionId: "s", messageId: message,
      timestamp: 100, payload: { text, segment } });
    sink.emit(frame, { voiceSnapshot: JSON.stringify(["r", "s", message, segment]) });
    return frame.length;
  };
  return { sink, reply, voice };
}

async function events(response) {
  return (await response.text()).split("\n\n").filter(Boolean).map(frame => JSON.parse(frame.slice(6)));
}

test("live viewers keep every update, reconnects keep every draft and the latest complete public text", async t => {
  const { sink, reply, voice } = start(t);
  const slow = reply();
  const live = events(reply());
  const disconnected = new AbortController();
  const first = events(reply(disconnected.signal));
  voice("🌱");
  disconnected.abort();
  sink.emit(encode({ type: "assistant.delta", payload: { text: "🌱" } }), "draft");
  voice("🌱 a");
  sink.emit(encode({ type: "assistant.delta", payload: { text: " a" } }), "draft");
  const middle = events(reply());
  voice("🌱 abc");
  sink.emit(encode({ type: "assistant.delta", payload: { text: "bc" } }), "draft");
  for (const type of ["tool.started", "permission.requested", "question.answered", "tool.completed"]) {
    sink.emit(encode({ type }));
  }
  voice("after", 1);
  voice("after tools", 1);
  voice("next message", 1, "other");
  sink.emit(encode({ type: "error" }));
  voice("recovered", 1, "other");
  const late = events(reply());
  sink.emit(encode({ type: "done" }));
  sink.close();
  assert.equal((await first).length, 1);
  assert.deepEqual(await live, await events(slow));
  const speech = stream => stream.filter(e => e.type === "assistant.voice.delta").map(e => e.payload.text);
  assert.equal(speech(await live).length, 7);
  assert.deepEqual(speech(await middle), ["🌱 a", "🌱 abc", "after", "after tools", "next message", "recovered"]);
  assert.deepEqual(speech(await late), ["🌱 abc", "after tools", "next message", "recovered"]);
  assert.deepEqual((await late).filter(e => e.type !== "assistant.voice.delta"),
    (await live).filter(e => e.type !== "assistant.voice.delta"));
  assert.deepEqual((await late).map(e => e.type), [
    "assistant.delta", "assistant.delta", "assistant.voice.delta", "assistant.delta",
    "tool.started", "permission.requested", "question.answered", "tool.completed",
    "assistant.voice.delta", "assistant.voice.delta", "error", "assistant.voice.delta", "done",
  ]);
});

for (const length of [1_000, 5_000]) {
  test(`reconnect retains one frame after ${length} four-byte voice additions`, async t => {
    const { sink, reply, voice } = start(t);
    let publicText = "", bytes = 0, last = 0;
    for (let i = 0; i < length; i++) {
      publicText += "word";
      last = voice(publicText);
      bytes += last;
    }
    const replay = reply();
    sink.close();
    const buffer = await replay.arrayBuffer();
    assert.equal(buffer.byteLength, last);
    assert.ok(last < length * 4 + 200);
    assert.equal(JSON.parse(new TextDecoder().decode(buffer).slice(6)).payload.text, publicText);
    t.diagnostic(`encoded ${bytes} bytes, replayed ${last} bytes`);
  });
}

test("stalled viewers catch up from compacted public snapshots without holding up a live reader", async t => {
  const { sink, reply } = start(t);
  const slow = reply();
  const live = reply().body.getReader();
  let encodes = 0;
  let text = "";
  for (let i = 1; i <= 500; i++) {
    text += "🍞 word ";
    const current = text;
    sink.emit(() => {
      encodes++;
      return encode({ type: "assistant.voice.delta", payload: { text: current, segment: 0 } });
    }, { voiceSnapshot: "turn 1" });
    const read = await live.read();
    assert.equal(JSON.parse(new TextDecoder().decode(read.value).slice(6)).payload.text, current);
  }
  assert.equal(encodes, 500);
  sink.emit(encode({ type: "assistant.delta", payload: { text: "additive" } }), "draft");
  sink.emit(encode({ type: "permission.requested" }));
  sink.emit(encode({ type: "permission.answered" }));
  sink.emit(encode({ type: "tool.completed" }));
  sink.emit(encode({ type: "done" }));
  sink.close();
  const delayed = await slow.arrayBuffer();
  const decoded = new TextDecoder().decode(delayed).split("\n\n").filter(Boolean).map(s => JSON.parse(s.slice(6)));
  assert.equal(decoded[0].payload.text, "🍞 word ");
  assert.equal(decoded.at(-6).payload.text, text);
  assert.deepEqual(decoded.slice(-5).map(e => e.type), [
    "assistant.delta", "permission.requested", "permission.answered", "tool.completed", "done",
  ]);
  assert(delayed.byteLength < 280 * 1024, delayed.byteLength + " stalled bytes");
  assert.equal(encodes, 500, "only one encoding for both readers");
  await live.cancel();
});

test("an unread turn encodes only the needed snapshots, including at a cancellation barrier", async t => {
  const { sink, reply } = start(t);
  let encodes = 0;
  const snapshot = (text, segment) => sink.emit(() => {
    encodes++;
    return encode({ type: "assistant.voice.delta", payload: { text, segment } });
  }, { voiceSnapshot: "turn/" + segment });
  let text = "";
  for (let i = 0; i < 5000; i++) snapshot(text += "word", 0);
  assert.equal(encodes, 0);
  sink.emit(encode({type: "tool.started"}));
  snapshot("after", 1);
  snapshot("after tools", 1);
  const first = events(reply());
  const second = events(reply());
  sink.emit(encode({type: "cancelled"}));
  sink.close();
  const frames = await first;
  assert.equal(encodes, 2);
  assert.deepEqual(frames, await second);
  assert.deepEqual(frames.map(e => e.type), ["assistant.voice.delta", "tool.started", "assistant.voice.delta", "cancelled"]);
  assert.equal(frames[0].payload.text, text);
  assert.equal(frames[2].payload.text, "after tools");
});
