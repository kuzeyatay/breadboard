import assert from "node:assert/strict";
import { test } from "node:test";
import { readBoundedBody, uploadInit } from "../src/main/bounded-body";
import { forwardAppStream } from "../src/main/app-stream-transport";
import { forwardVoiceRequest } from "../src/main/voice-transport";

function chunks(...parts: Uint8Array<ArrayBuffer>[]) {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

test("protocol bodies forward exactly the bytes in each view, including the boundary and empty uploads", async () => {
  const block = Buffer.from([255, 0, 1, 2, 3, 254]);
  const stream = chunks(block.subarray(1, 2), new Uint8Array(0), block.subarray(2, 5));
  const result = await readBoundedBody(stream, 4);
  assert(result);
  const headers = new Headers();
  const init = uploadInit(result, headers);
  assert.equal(headers.get("content-length"), "4");
  assert.equal(init.duplex, "half");
  const sent = await new Request("http://127.0.0.1/", { method: "POST", ...init, headers }).arrayBuffer();
  assert.deepEqual([...new Uint8Array(sent)], [0, 1, 2, 3]);
  assert.equal(result.parts.length, 0);
  assert.equal(stream.locked, false);
  const empty = await readBoundedBody(chunks(), 0);
  assert(empty);
  assert.equal(empty.size, 0);
  assert(uploadInit(empty, new Headers()).body instanceof ArrayBuffer);
  assert.deepEqual(uploadInit(undefined, new Headers()), {});
});

test("single-part requests keep exact byte ranges and cancellation releases unread chunks", async () => {
  const bytes = Uint8Array.of(0, 1, 2, 3);
  const tiny = await readBoundedBody(chunks(bytes.subarray(1, 3)), 2);
  assert(tiny);
  const headers = new Headers();
  const init = uploadInit(tiny, headers);
  const sent = await new Request("http://127.0.0.1/", { method: "POST", ...init, headers }).arrayBuffer();
  assert.deepEqual([...new Uint8Array(sent)], [1, 2]);
  const upload = await readBoundedBody(chunks(bytes, bytes, bytes), 12);
  assert(upload);
  const large = uploadInit(upload, new Headers());
  assert(large.body instanceof ReadableStream);
  await large.body.cancel();
  assert.equal(upload.parts.length, 0);
});

test("oversized protocol bodies cancel their source, and stream errors release the lock", async () => {
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) { controller.enqueue(new Uint8Array(3)); },
    cancel() { cancelled++; },
  });
  assert.equal(await readBoundedBody(stream, 5), null);
  assert.equal(cancelled, 1);
  assert.equal(stream.locked, false);
  const broken = new ReadableStream<Uint8Array<ArrayBuffer>>({ pull() { throw new Error("broken stream"); } });
  await assert.rejects(readBoundedBody(broken, 2), /broken stream/);
  assert.equal(broken.locked, false);
});

for (const [label, forward, route, limit] of [
  ["chat", forwardAppStream, "/api/hermes/sessions/one/direct", 32],
  ["voice", forwardVoiceRequest, "/api/speech/upload", 26],
] as const) {
  test(label + " forwards one exact request and rejects overflow before reading credentials", async () => {
    const url = new URL(route, "http://127.0.0.1:32123");
    let sent = 0, lookups = 0;
    const target = { cookies: { get: async () => { lookups++; return []; } } } as unknown as Parameters<typeof forward>[2];
    const request = (body: ReadableStream<Uint8Array>) => new Request(url, {
      method: "POST", body, duplex: "half",
    } as RequestInit);
    const upstream: typeof fetch = async (_url, init) => {
      sent++;
      assert(init?.body instanceof ReadableStream);
      assert.equal(new Headers(init.headers).get("Content-Length"), "3");
      const received = await new Request(url, init).arrayBuffer();
      assert.deepEqual([...new Uint8Array(received)], [11, 12, 13]);
      return new Response("received");
    };
    const accepted = await forward(url, request(chunks(Uint8Array.of(11), Uint8Array.of(12, 13))), target, upstream);
    assert.equal(await accepted.text(), "received");
    const mb = new Uint8Array(1024 * 1024);
    const overflow = chunks(...Array.from({ length: limit }, () => mb), Uint8Array.of(0));
    const rejected = await forward(url, request(overflow), target, upstream);
    assert.equal(rejected.status, 413);
    assert.equal(rejected.headers.get("access-control-allow-origin"), url.origin);
    assert.equal(lookups, 1);
    assert.equal(sent, 1);
  });
}
