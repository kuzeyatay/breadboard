import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { ensureImagesBridge } from "../src/lib/wardrobe/bridge.ts";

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
