import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/lib/speech/voicebox-client.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const responseModule = fs.readFileSync(new URL("../src/lib/speech/voicebox-response.ts", import.meta.url), "utf8");
const responseCode = ts.transpileModule(responseModule, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const tick = () => new Promise(resolve => setImmediate(resolve));
const lease = { id: "speech-test", targetId: "voicebox" };
class RouteError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function fixture({ acquire = async () => lease, respond = () => Response.json({ ready: true }), onRelease } = {}) {
  const events = { acquired: 0, released: [], fetched: 0 };
  const timers = new Set();
  const exports = {};
  const dependencies = {
    "server-only": {},
    "@/lib/server-auth": { RouteError },
    "@/lib/supervisor-control": {
      async acquireServiceLease() { events.acquired++; return acquire(); },
      async releaseSupervisorLease(held) {
        if (held) { events.released.push(held); onRelease?.(held); }
      },
      SupervisorResourceExhaustedError: class extends Error {},
    },
    "../external-runtime-filesystem.ts": { externalRuntimeFilesystem: { readFileSync() { throw Error("No status file"); } } },
    "../external-runtime-path.ts": { externalRuntimePath: path },
    "./startup-status": {},
  };
  const responseExports = {};
  vm.runInNewContext(responseCode, { exports: responseExports, require: name => dependencies[name] });
  dependencies["./voicebox-response.ts"] = responseExports;
  vm.runInNewContext(outputText, {
    exports, require: name => dependencies[name], process: { env: {}, cwd: () => "." },
    URL, Response, ReadableStream, AbortController, AbortSignal, DOMException, Error,
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
    async fetch(url, init) {
      events.fetched++;
      init.signal.throwIfAborted();
      return respond(url, init);
    },
  });
  return { ...exports, events, expire() { for (const callback of [...timers]) callback(); }, timers };
}

test("cold service startup has its own budget before the speech request timer begins", async () => {
  const starting = Promise.withResolvers();
  const client = fixture({ acquire: () => starting.promise });
  const operation = client.voiceboxJson("/profiles");
  client.expire();
  starting.resolve(lease);
  assert.deepEqual(await operation, { ready: true });
  assert.deepEqual(client.events, { acquired: 1, fetched: 1, released: [lease] });
  assert.equal(client.timers.size, 0);
});

for (const cause of ["deadline", "caller"]) {
  test(cause + " frees an unread response even when its first chunk is buffered", async () => {
    const caller = new AbortController();
    let cancelled = 0;
    const client = fixture({ respond: () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(Uint8Array.of(42)); },
      cancel() { cancelled++; },
    })) });
    const response = await client.voiceboxFetch("/audio", { signal: caller.signal });
    await tick();
    if (cause === "deadline") client.expire();
    else caller.abort();
    await tick();
    assert.deepEqual(client.events.released, [lease]);
    assert.equal(cancelled, 1);
    await assert.rejects(response.arrayBuffer());
    assert.equal(client.timers.size, 0);
  });
}

test("a request already cancelled never wakes Voicebox", async () => {
  const client = fixture();
  await assert.rejects(client.voiceboxFetch("/models", { signal: AbortSignal.abort() }), { status: 499 });
  assert.deepEqual(client.events, { acquired: 0, released: [], fetched: 0 });
});

test("caller cancellation during startup releases the eventual grant without contacting Voicebox", async () => {
  const starting = Promise.withResolvers();
  const caller = new AbortController();
  const client = fixture({ acquire: () => starting.promise });
  const rejected = assert.rejects(client.voiceboxFetch("/models", { signal: caller.signal }), { status: 499 });
  caller.abort();
  assert.equal(await Promise.race([rejected.then(() => "cancelled"), tick().then(() => "waiting")]), "cancelled");
  starting.resolve(lease);
  await tick();
  assert.deepEqual(client.events, { acquired: 1, released: [lease], fetched: 0 });
});

test("upstream disconnect releases the service while the consumer leaves a chunk unread", async () => {
  let upstream;
  const client = fixture({ respond: () => new Response(new ReadableStream({
    start(stream) { upstream = stream; stream.enqueue(Uint8Array.of(42)); },
  })) });
  const response = await client.voiceboxFetch("/audio");
  await tick();
  upstream.error(new Error("Speech service disconnected"));
  await tick();
  assert.deepEqual(client.events.released, [lease]);
  await assert.rejects(response.arrayBuffer(), /disconnected/);
  assert.equal(client.timers.size, 0);
});

test("explicit body cancellation, empty responses and passive health reads clean up", async () => {
  const client = fixture({ respond: url => url.endsWith("/empty")
    ? new Response(null, { status: 204 }) : new Response("audio") });
  const response = await client.voiceboxFetch("/audio");
  await response.body.cancel();
  assert.equal((await client.voiceboxFetch("/empty")).status, 204);
  assert.equal(await (await client.voiceboxFetch("/health")).text(), "audio");
  assert.equal(await (await client.voiceboxObservationFetch("/models")).text(), "audio");
  client.expire();
  assert.deepEqual(client.events, { acquired: 2, fetched: 4, released: [lease, lease] });
  assert.equal(client.timers.size, 0);
});

test("malformed successful JSON reports a service error and a legitimate empty reply is preserved", async () => {
  const client = fixture({ respond: url => url.endsWith("/empty")
    ? new Response(null, { status: 204 }) : new Response("{") });
  await assert.rejects(client.voiceboxJson("/profiles"), { status: 502 });
  await assert.rejects(client.voiceboxObservationJson("/models/status"), { status: 502 });
  assert.equal(await client.voiceboxJson("/empty"), null);
});

test("the HTTP connection closes and its lease is returned when streaming audio is abandoned", { timeout: 10_000 }, async t => {
  const disconnected = Promise.withResolvers();
  const released = Promise.withResolvers();
  const server = http.createServer((_request, reply) => {
    reply.once("close", disconnected.resolve);
    reply.writeHead(200, { "content-type": "audio/wav" });
    reply.write(Buffer.from([1, 2, 3]));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const client = fixture({
    respond: (_url, init) => fetch("http://127.0.0.1:" + server.address().port + "/audio", init),
    onRelease: released.resolve,
  });
  const caller = new AbortController();
  const response = await client.voiceboxFetch("/audio", { signal: caller.signal });
  await tick();
  caller.abort();
  await Promise.all([disconnected.promise, released.promise]);
  assert.deepEqual(client.events.released, [lease]);
  await assert.rejects(response.arrayBuffer(), { status: 499 });
});
