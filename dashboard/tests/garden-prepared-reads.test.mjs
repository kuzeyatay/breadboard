import assert from "node:assert/strict";
import test from "node:test";
import { gardenReads } from "./helpers/garden-reads.mjs";

const row = { id: 8, user_id: 7, isOwn: true, conversationId: "c8", active: false, updated_at: "first" };
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test("direct links and hover only prepare read-only requests until selection", async () => {
  for (const direct of [true, false]) for (const result of ["ready", "unsupported", "rebound", "active"]) {
    const calls = [];
    const reader = gardenReads(async url => {
      const params = new URL(url, "http://localhost").searchParams;
      assert.equal(params.get("sessionId"), "8");
      const preparing = params.get("prepareTranscript") === "1";
      calls.push(preparing ? "prepare" : "open");
      if (preparing && result === "unsupported") return Response.json({ sessions: [] });
      return Response.json({ sessions: [{
        ...row, active: preparing && result === "active",
        conversationId: preparing && result === "rebound" ? "different" : "c8",
        messages: [preparing ? "early" : "ordinary"],
      }] });
    }, direct ? "8" : null, true, { initialRows: direct ? [] : [row] });
    try {
      reader.prefetchChatTranscript("8");
      reader.prefetchChatTranscript("8");
      await nextTurn();
      assert.deepEqual(calls, ["prepare"]);
      assert.equal(reader.rows.current[0]?.messages, undefined);
      reader.rows.current = [row];
      reader.activeChatIdRef.current = 8;
      const opened = reader.loadChatTranscript(8);
      assert.equal(opened, reader.loadChatTranscript(8));
      assert.equal(await opened, true);
      assert.deepEqual(calls, result === "ready" ? ["prepare"] : ["prepare", "open"]);
      assert.deepEqual(reader.rows.current[0].messages, [result === "ready" ? "early" : "ordinary"]);
      assert.equal(reader.ports.size, 0);
    } finally { reader.dispose(); }
  }
});

test("hover skips ineligible rows and cancels superseded reads without opening a chat", async () => {
  const calls = [];
  const reader = gardenReads(async (url, { signal }) => {
    calls.push({ url, signal });
    return Response.json({ sessions: [] });
  }, null, true, { initialRows: [row, { ...row, id: 9 }, { ...row, id: 10, active: true },
    { ...row, id: 11, isOwn: false }, { ...row, id: 12, temporary: true }, { ...row, id: 13, archived: true }] });
  try {
    for (const id of ["10", "11", "12", "13", "14", "other"]) reader.prefetchChatTranscript(id);
    await nextTurn();
    assert.equal(calls.length, 0);
    reader.prefetchChatTranscript("8");
    await nextTurn();
    reader.prefetchChatTranscript("9");
    await nextTurn();
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ url }) => url.includes("prepareTranscript=1")));
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(calls[1].signal.aborted, false);
    reader.peer.notifyAuthChanged();
    assert.equal(calls[1].signal.aborted, true);
    assert.equal(reader.ports.size, 0);
  } finally { reader.dispose(); }
});

test("leaving a selected chat while its prepared body loads suppresses fallback", async () => {
  let release, calls = 0;
  const reader = gardenReads(async () => {
    calls++;
    return { ok: true, json: () => new Promise(resolve => { release = resolve; }) };
  }, "8");
  try {
    const pending = reader.loadChatTranscript(8);
    await nextTurn();
    reader.activeChatIdRef.current = 9;
    release({ sessions: [] });
    assert.equal(await pending, false);
    assert.equal(calls, 1);
    assert.equal(reader.rows.current[0].messages, undefined);
  } finally { reader.dispose(); }
});
