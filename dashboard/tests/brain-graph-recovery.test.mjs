import assert from "node:assert/strict";
import test from "node:test";
import { fetchBrainGraph } from "../src/lib/profile/fetch-brain-graph.ts";

test("the initial Knowledge read recovers from a lost connection and a restarting server", async (t) => {
  const graph = { revision: "ready", nodes: [], edges: [], scopeOptions: [] };
  const responses = [new TypeError("Failed to fetch"), new Response(null, { status: 503 }), Response.json(graph)];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  assert.deepEqual(await fetchBrainGraph(new URLSearchParams("scope=all"), new AbortController().signal), graph);
  assert.equal(fetch.mock.callCount(), 3);
});

test("a revoked Knowledge scope fails immediately, including revision probes", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Access revoked." }, { status: 404 }));
  await assert.rejects(fetchBrainGraph(new URLSearchParams("scope=organization"), new AbortController().signal, true), { status: 404 });
  assert.equal(fetch.mock.callCount(), 1);
});

test("navigating away cancels a pending retry", async (t) => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const pending = fetchBrainGraph(new URLSearchParams(), controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("a persistent outage settles and a user retry can load the map", async (t) => {
  const graph = { revision: "ready", nodes: [], edges: [], scopeOptions: [] };
  let online = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => online
    ? Response.json(graph) : new Response(null, { status: 503 }));
  const read = () => fetchBrainGraph(new URLSearchParams(), new AbortController().signal);
  await assert.rejects(read(), /Thought Topology could not be loaded/);
  assert.equal(fetch.mock.callCount(), 3);
  online = true;
  assert.deepEqual(await read(), graph);
});

test("conditional polls accept a matching revision or a full replacement", async (t) => {
  const graph = { revision: "changed", nodes: [], edges: [], scopeOptions: [] };
  const replies = [{ revision: "known", generatedAt: "today" }, graph, { revision: "other" }];
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    assert.equal(new URL(url, "http://localhost").searchParams.get("knownRevision"), "known");
    return Response.json(replies.shift());
  });
  const read = () => fetchBrainGraph(new URLSearchParams(), new AbortController().signal, "known");
  assert.equal(await read(), null);
  assert.deepEqual(await read(), graph);
  await assert.rejects(read(), /incomplete/);
  assert.equal(fetch.mock.callCount(), 3);
});
