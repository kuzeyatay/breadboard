// node qa/memory/bench-voice-transfer.mjs [saved/voice-chat-link.ts]
// In-process Node BroadcastChannel and a connected SSE consumer, without
// a microphone, model, UI rendering or network. One response per addition.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as current from "../../dashboard/src/lib/speech/voice-chat-link.ts";
import { encodeSseEvent } from "../../dashboard/src/lib/hermes/events.ts";

const arms = { current };
if (process.argv[2]) arms.control = await import(pathToFileURL(resolve(process.argv[2])).href);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function measurement() {
  const started = performance.now(), cpu = process.cpuUsage();
  return () => {
    const { user, system } = process.cpuUsage(cpu);
    return { ms: performance.now() - started, cpuMs: (user + system) / 1000 };
  };
}

function liveEvents(count) {
  const end = measurement();
  let bytes = 0, text = "";
  for (let i = 0; i < count; i++) {
    text += "word";
    const data = encoder.encode(encodeSseEvent({ type: "assistant.voice.delta", sessionId: "s",
      messageId: "m", timestamp: 100, payload: { text, segment: 0 } }));
    bytes += data.length;
    const event = JSON.parse(decoder.decode(data).slice(6));
    assert.equal(event.payload.text.length, text.length);
  }
  return { ...end(), bytes };
}

async function play(link, length, count) {
  const history = Array.from({ length }, (_, i) => ({ id: String(i), role: i % 2 ? "assistant" : "user",
    content: ("note " + i + " ").padEnd(1024, ".") }));
  const host = link.createVoiceChatHost({ busy: false, messages: history }, () => assert.fail());
  let pending = Promise.withResolvers();
  const client = link.connectVoiceChat(host.key, value => pending.resolve(value), () => pending.reject(Error("Closed")));
  const guard = setTimeout(() => pending.reject(Error("No reply")), 60000);
  try {
    assert.deepEqual((await pending.promise).messages, history);
    const end = measurement();
    let text = "", last;
    for (let i = 0; i < count; i++) {
      text += "word";
      pending = Promise.withResolvers();
      host.update({ busy: true, messages: [...history,
        { role: "assistant", id: "m", content: "", voiceStream: { text, segment: 0 } }] });
      last = (await pending.promise).messages;
      assert.equal(last.at(-1).voiceStream.text.length, text.length);
    }
    const result = end();
    assert.deepEqual(last.slice(0, -1), history);
    assert.equal(last.at(-1).voiceStream.text, text);
    return result;
  } finally { clearTimeout(guard); client.close(); host.close(); }
}

function medians(rows) {
  return Object.fromEntries(Object.keys(rows[0]).map(key =>
    [key, rows.map(row => row[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)]]));
}
for (const count of [1000, 5000]) {
  const length = 100;
  const samples = Object.fromEntries(Object.keys(arms).map(key => [key, []]));
  const live = [];
  for (let trial = 0; trial < 6; trial++) {
    const bytes = liveEvents(count);
    if (trial) live.push(bytes);
    for (const key of trial % 2 ? Object.keys(arms) : Object.keys(arms).reverse()) {
      const row = await play(arms[key], length, count);
      if (trial) samples[key].push(row);
    }
  }
  console.log(JSON.stringify({ count, historyRows: length, connectedSse: medians(live),
    detached: Object.fromEntries(Object.entries(samples).map(([key, rows]) => [key, medians(rows)])) }));
}
