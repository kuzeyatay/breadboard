import assert from "node:assert/strict";
import test from "node:test";
import { callRuntimeAgentService, RuntimeAgentServiceError } from "../src/lib/runtime-agent-service.ts";

const services = {
  openwork: "OPENWORK", openscience: "OPENSCIENCE", "money-printer": "MONEY_PRINTER",
  wardrobe: "WARDROBE", "inbox-zero-stack": "INBOX_ZERO",
};

function status(id = "openwork", options = {}) {
  const prefix = "BREADBOARD_" + services[id] + "_SERVICE_";
  return callRuntimeAgentService(id, "/v1/status", { scope: { userId: 1 } }, {
    env: { [prefix + "URL"]: "http://127.0.0.1:1", [prefix + "TOKEN"]: "x".repeat(32) }, ...options,
  });
}

test("agent adapters reject malformed successful replies and preserve service errors", async (t) => {
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const id of Object.keys(services)) {
    for (const payload of [null, [], { ok: false, error: { message: "warming" } }, { ok: true }]) {
      response = Response.json(payload);
      await assert.rejects(status(id), e => e instanceof RuntimeAgentServiceError && e.status === 502);
    }
    response = Response.json({ ok: false, error: { message: "setup required" } }, { status: 409 });
    await assert.rejects(status(id), e => e.status === 409 && e.message === "setup required");
    response = new Response("temporarily unavailable", { status: 503 });
    await assert.rejects(status(id), e => e instanceof RuntimeAgentServiceError && e.status === 503);
    response = Response.json({ ok: true, result: { available: false } });
    assert.deepEqual(await status(id), { available: false });
  }
});

test("oversized declared or streamed gateway replies cancel their body and release the reader", async (t) => {
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const declared of [true, false]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { if (!declared) controller.enqueue(new Uint8Array(256 * 1024 + 1)); },
      cancel() { cancelled = true; },
    });
    response = new Response(body, { headers: declared ? { "content-length": String(256 * 1024 + 1) } : {} });
    await assert.rejects(status(), e => e.status === 502 && /exceeded its bound/u.test(e.message));
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  }
});

test("an agent request preserves caller cancellation and distinguishes its timeout", async (t) => {
  t.mock.method(globalThis, "fetch", async (_input, { signal }) => {
    signal.throwIfAborted();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const cause = new Error("caller stopped");
  await assert.rejects(status("wardrobe", { signal: AbortSignal.abort(cause) }), e => e === cause);
  await assert.rejects(status("wardrobe", { timeoutMs: 20 }), e => e.status === 504);
});

test("connection loss before or after headers produces a service error and releases the body", async (t) => {
  const reset = new TypeError("fetch failed");
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw reset; });
  await assert.rejects(status(), e => e.status === 502);
  const stream = new ReadableStream({ start(controller) { controller.error(reset); } });
  fetch.mock.mockImplementation(async () => new Response(stream, { status: 503 }));
  await assert.rejects(status(), e => e.status === 503);
  assert.equal(stream.locked, false);
});
