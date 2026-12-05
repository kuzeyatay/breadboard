import assert from "node:assert/strict";
import test from "node:test";
import { readRuntimeResponseJson, RuntimeResponseFormatError } from "../src/lib/runtime-response-json.ts";
import { callLocalMcpBrokerTool } from "../src/lib/agent-runtime/local-mcp-broker.ts";
import { semanticMemoryClient } from "../src/lib/mem0/client.ts";

test("runtime replies release rejected bodies before waiting for a stalled transport", async () => {
  for (const headers of [{ "content-length": "65" }, { "content-length": "invalid" }, {}]) {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(65)); },
      cancel() { cancelled = true; return new Promise(() => {}); },
    });
    await assert.rejects(readRuntimeResponseJson(new Response(stream, { headers }), 64, "Runtime"), RuntimeResponseFormatError);
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  }
});

test("fragmented runtime JSON at the byte limit preserves multi-byte text", async () => {
  const obj = { text: "🌻".repeat(2200) };
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let index = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (index === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(index, ++index));
    },
  });
  assert.deepEqual(await readRuntimeResponseJson(new Response(stream), bytes.length, "Runtime"), obj);
  assert.equal(stream.locked, false);
});

test("runtime replies distinguish read failures from malformed JSON, empty bodies and invalid UTF-8", async () => {
  for (const bytes of [null, "", '{"foo":', Uint8Array.of(34, 255, 34)]) {
    await assert.rejects(readRuntimeResponseJson(new Response(bytes), 64, "Runtime"), RuntimeResponseFormatError);
  }
  const error = new DOMException("Request aborted", "AbortError");
  const stream = new ReadableStream({ start(controller) { controller.error(error); } });
  await assert.rejects(readRuntimeResponseJson(new Response(stream), 64, "Runtime"), cause => cause === error);
  assert.equal(stream.locked, false);
});

test("service clients release leases after malformed replies and accept the next healthy reply", async t => {
  const token = "local-test".repeat(4);
  const env = {
    BREADBOARD_RUNTIME_V2_ACTIVE: "true",
    BREADBOARD_SUPERVISOR_CONTROL_URL: "http://127.0.0.1:20001", BREADBOARD_SUPERVISOR_CONTROL_TOKEN: token,
    BREADBOARD_MEM0_SERVICE_URL: "http://127.0.0.1:20002", BREADBOARD_MEM0_SERVICE_TOKEN: token,
    BREADBOARD_LOCAL_MCP_BROKER_URL: "http://127.0.0.1:20003", BREADBOARD_LOCAL_MCP_BROKER_TOKEN: token,
  };
  const leases = [];
  let issue = "oversize";
  let cancelledBodies = 0;
  const abort = new AbortController();
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    const [, , , serviceId, operation] = url.pathname.split("/");
    if (operation === "lease-contract") return Response.json({ protocolVersion: 1, serviceId, acquireTimeoutMs: 180_000 });
    if (operation === "lease") {
      leases.push("acquire:" + serviceId);
      return Response.json({ serviceId, leaseId: serviceId });
    }
    if (operation === "release") {
      leases.push("release:" + serviceId);
      return Response.json({ released: true });
    }
    assert.ok(["/v1/call", "/v1/search"].includes(url.pathname));
    if (issue === "cancel") {
      abort.abort(new Error("Chat stopped"));
      init.signal.throwIfAborted();
    }
    if (issue === "oversize") {
      const body = new ReadableStream({ cancel() { cancelledBodies++; } });
      return new Response(body, { headers: { "content-length": "2000000" } });
    }
    return Response.json({ ok: true, result: url.pathname === "/v1/search" ? [] : { result: "done" } });
  });
  const mem0 = await semanticMemoryClient(env);
  assert.ok(mem0);
  const broker = signal => callLocalMcpBrokerTool({ env, userId: 1, slug: "fixture", tool: "echo", args: {},
    config: { profileRevision: 1, profileDigest: "fixture", timeout: 5000 }, signal });
  for (const [service, run, healthy] of [
    ["mem0-semantic-engine", () => mem0.search("test", { userId: 1 }), []],
    ["local-mcp-broker", () => broker(), "done"],
  ]) {
    leases.length = 0;
    issue = "oversize";
    await assert.rejects(run(), { code: "invalid_response" });
    issue = "healthy";
    assert.deepEqual(await run(), healthy);
    assert.deepEqual(leases, ["acquire:" + service, "release:" + service, "acquire:" + service, "release:" + service]);
  }
  assert.equal(cancelledBodies, 2);
  leases.length = 0;
  issue = "cancel";
  await assert.rejects(broker(abort.signal), { code: "cancelled" });
  await assert.rejects(broker(abort.signal), { code: "cancelled" });
  assert.deepEqual(leases, ["acquire:local-mcp-broker", "release:local-mcp-broker"]);
});
