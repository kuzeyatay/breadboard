import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";
import { ensureImagesBridge } from "../src/lib/wardrobe/bridge.ts";

test("Wardrobe loads image generation only for a valid edit and preserves the request", async t => {
  const calls = [];
  let imports = 0;
  globalThis.__wardrobeTestEdit = input => { calls.push(input); return { buffer: Buffer.of(1, 2, 3) }; };
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "../hermes/artifact-image-service.ts") {
      imports++;
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(`
        export const isGeneratedImageSize = size => size === "1024x1024";
        export const generateArtifactImage = input => globalThis.__wardrobeTestEdit(input);
      `) };
    }
    return next(specifier, context);
  } });
  t.after(() => { hooks.deregister(); delete globalThis.__wardrobeTestEdit; });
  const bridge = await ensureImagesBridge("http://127.0.0.1:1/v1", 42);
  t.after(() => bridge.close());
  function send(body) {
    return fetch(bridge.baseUrl + "/images/edits", {
      method: "POST", headers: { authorization: `Bearer ${bridge.apiKey}` },
      body, signal: AbortSignal.timeout(5_000),
    });
  }
  const form = new FormData();
  form.set("prompt", "   a red jacket ");
  form.set("size", "1024x1024");
  const invalid = await send(form);
  assert.equal(invalid.status, 400);
  await invalid.text();
  assert.equal(imports, 0);
  form.append("image[]", new Blob([Uint8Array.of(9,8,7)], {type:"image/png"}), "sample.png");
  const edited = await send(form);
  assert.equal(edited.status, 200);
  assert.deepEqual((await edited.json()).data, [{ b64_json: "AQID" }]);
  assert.equal(imports, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, "a red jacket");
  assert.equal(calls[0].userId, 42);
  assert.equal(calls[0].size, "1024x1024");
  assert.deepEqual(calls[0].sourceImages, [{dataUrl: "data:image/png;base64,CQgH"}]);
});

test("Wardrobe rejects an oversized declared upload before accepting any image bytes", { timeout: 8_000 }, async t => {
  const bridge = await ensureImagesBridge("http://127.0.0.1:1/v1");
  t.after(() => bridge.close());
  const request = http.request(bridge.baseUrl + "/images/edits", {
    method: "POST",
    headers: {
      authorization: `Bearer ${bridge.apiKey}`,
      "content-length": 40 * 1024 * 1024 + 1,
      "content-type": "multipart/form-data; boundary=image",
    },
    signal: AbortSignal.timeout(2_000),
  });
  t.after(() => request.destroy());
  const pending = once(request, "response");
  request.flushHeaders();
  const [response] = await pending;
  assert.equal(response.statusCode, 413);
  assert.equal(response.headers.connection, "close");
  response.resume();
  await once(response, "end");
});

test("Wardrobe forwards fragmented binary uploads intact after a caller disconnects", { timeout: 8_000 }, async t => {
  let forwarded = 0;
  const upstream = http.createServer((request, response) => {
    forwarded++;
    request.pipe(response);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const bridge = await ensureImagesBridge(`http://127.0.0.1:${upstream.address().port}/v1`);
  t.after(() => bridge.close());
  const post = () => http.request(bridge.baseUrl + "/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.apiKey}`, "content-type": "application/octet-stream" },
    signal: AbortSignal.timeout(5_000),
  });
  const interrupted = post();
  interrupted.on("error", () => {});
  interrupted.write(Buffer.of(1));
  await once(interrupted, "socket");
  interrupted.destroy();
  const request = post();
  const reply = once(request, "response");
  const original = Buffer.alloc(137_641);
  for (let i = 0; i < original.length; i++) original[i] = i % 256;
  for (let i = 0; i < original.length; i += 257) request.write(original.subarray(i, i + 257));
  request.end();
  const [response] = await reply;
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(Buffer.concat(chunks), original);
  assert.equal(forwarded, 1);
});

test("Wardrobe streams a partial response and cancels its upstream request on shutdown", { timeout: 12_000 }, async t => {
  let upstreamClosed;
  const closed = new Promise(resolve => { upstreamClosed = resolve; });
  const upstream = http.createServer((request, response) => {
    if (request.url === "/v1/status") {
      response.writeHead(409, { "content-type": "application/json" });
      response.end('{"reason":"busy"}');
      return;
    }
    response.once("close", upstreamClosed);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: first\n\n");
    // Keep the upstream open. The first chunk must reach the client before EOF.
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const bridge = await ensureImagesBridge(`http://127.0.0.1:${upstream.address().port}/v1`);
  t.after(() => bridge.close());
  const headers = { authorization: `Bearer ${bridge.apiKey}` };
  const error = await fetch(bridge.baseUrl + "/status", { headers });
  assert.equal(error.status, 409);
  assert.deepEqual(await error.json(), {reason:"busy"});
  const response = await fetch(bridge.baseUrl + "/responses", { headers, signal:AbortSignal.timeout(8_000) });
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
  bridge.close();
  await closed;
  await assert.rejects(reader.read());
});
