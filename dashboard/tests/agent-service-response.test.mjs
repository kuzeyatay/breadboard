import assert from "node:assert/strict";
import test from "node:test";
import { health as classroomHealth, readClassroom } from "../src/lib/classroom/client.ts";
import { currentProject } from "../src/lib/openscience/client.ts";
import { health as openworkHealth, listMessages, openArtifact } from "../src/lib/openwork/client.ts";
import { fetchAsset, getJob } from "../src/lib/wardrobe/client.ts";

const origin = "http://127.0.0.1:1";
const connection = { baseUrl: origin, serverUrl: origin, workspaceId: "room", token: "fixture" };

for (const [label, operation, expected] of [
  ["Classroom health", () => classroomHealth(origin), /limit/],
  ["Classroom document", () => readClassroom(origin, "class"), /limit/],
  ["Wardrobe job", () => getJob(origin, "job"), { name: "WardrobeApiError", status: 502 }],
  ["Wardrobe asset", () => fetchAsset(origin, "/image.png"), { name: "WardrobeApiError", status: 502 }],
  ["OpenWork messages", () => listMessages(connection, "session"), { name: "OpenworkApiError", status: 502 }],
  ["OpenWork artifact", () => openArtifact(connection, "fixture", { maximumBytes: 16 }), { name: "OpenworkApiError", status: 502 }],
  ["OpenScience project", () => currentProject(connection), /more data/],
  ["OpenWork health", () => openworkHealth(origin), null],
]) {
  test(label + " releases an oversized reply without waiting for more bytes or cancellation", async t => {
    const cancel = Promise.withResolvers();
    let writer;
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { writer = controller; },
      cancel() { cancelled = true; return cancel.promise; },
    });
    t.mock.method(globalThis, "fetch", async () =>
      new Response(body, { headers: { "content-length": String(256 * 1024 * 1024) } }));
    const result = expected ? assert.rejects(operation(), expected)
      : operation().then(value => assert.deepEqual(value, { ok: false }));
    const expired = Promise.withResolvers();
    const timer = setTimeout(() => expired.resolve("stuck"), 250);
    try {
      assert.notEqual(await Promise.race([result, expired.promise]), "stuck");
      assert.equal(cancelled, true);
      assert.equal(body.locked, false);
    } finally {
      clearTimeout(timer);
      if (!cancelled) writer.close();
      cancel.resolve();
      await result.catch(() => {});
    }
  });
}

test("OpenWork releases a failed health check without consuming the error body", async t => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  t.mock.method(globalThis, "fetch", async () => new Response(body, {status:503}));
  assert.deepEqual(await openworkHealth(origin), {ok:false});
  assert.equal(cancelled, true);
});

test("Wardrobe preserves binary data and releases an oversized chunked job", async t => {
  const bytes = Uint8Array.of(0, 0xff, 2, 0x80);
  let result = new Response(bytes);
  t.mock.method(globalThis, "fetch", async () => result);
  assert.deepEqual(await fetchAsset(origin, "/image.png"), Buffer.from(bytes));
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      // Reusing the buffer also exercises the reader's aggregate limit.
      const chunk = new Uint8Array(1024 * 1024);
      for (let i = 0; i < 10; i++) controller.enqueue(chunk);
      controller.close();
    },
    cancel() { cancelled = true; },
  });
  result = new Response(body);
  await assert.rejects(getJob(origin, "job"), error => error.status === 502 && /limit/.test(error.message));
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  result = Response.json({ id: "job" });
  assert.equal((await getJob(origin, "job")).id, "job");
});

test("Classroom keeps a meaningful status on a non-JSON error but propagates a dropped successful body", async t => {
  let result = new Response("worker offline", { status: 503 });
  t.mock.method(globalThis, "fetch", async () => result);
  await assert.rejects(classroomHealth(origin), /503/);
  const failure = new Error("transport stopped");
  result = new Response(new ReadableStream({ start(controller) { controller.error(failure); } }));
  await assert.rejects(classroomHealth(origin), error => error === failure);
});
