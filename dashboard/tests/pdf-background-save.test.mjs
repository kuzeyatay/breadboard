import assert from "node:assert/strict";
import test from "node:test";
import { pdfBlob, pdfBodyView, PdfSaveQueue, PdfSaveSession } from "../src/lib/pdf-save-client.ts";

test("blob and upload snapshot the exact PDF range from the original buffer", async () => {
  const source = new Uint8Array([99, 1, 2, 3, 98]);
  const bytes = source.subarray(1, 4);
  const view = pdfBodyView(bytes);
  assert.equal(view.buffer, source.buffer);
  const blob = pdfBlob(bytes);
  const whole = bytes.slice();
  const requests = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (url, init) => {
    assert(init.body instanceof Blob);
    assert.equal(init.body.type, "application/pdf");
    requests.push(new Request(new URL(url, "https://example.test"), init));
    return new Response("{}");
  });
  assert.equal(await queue.enqueue(async () => whole), true);
  assert.equal(await queue.enqueue(async () => bytes), true);
  assert.equal(requests.length, 2);
  whole.fill(0);
  source.fill(0);
  for (const output of [blob, ...requests]) {
    assert.deepEqual([...new Uint8Array(await output.arrayBuffer())], [1, 2, 3]);
  }
});

test("shared and resizable buffers are converted to fixed, unshared PDF bytes", () => {
  for (const buffer of [new SharedArrayBuffer(5), new ArrayBuffer(5, { maxByteLength: 10 })]) {
    const bytes = new Uint8Array(buffer, 1, 3);
    bytes.set([1, 2, 3]);
    const view = pdfBodyView(bytes);
    bytes.fill(0);
    assert(view.buffer instanceof ArrayBuffer && !view.buffer.resizable);
    assert.deepEqual([...view], [1, 2, 3]);
  }
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const bodyBytes = async init => [...new Uint8Array(await init.body.arrayBuffer())];
const ok = () => new Response("{}", { status: 200 });
const document = () => ({
  value: 0,
  get annotationStorage() { return { serializable: { hash: String(this.value) } }; },
  async saveDocument() { return new Uint8Array([this.value]); },
});

test("leaving during serialization keeps the save alive through upload", async () => {
  const capture = deferred(), upload = deferred();
  const bodies = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
    bodies.push(await bodyBytes(init));
    return upload.promise;
  });
  const unsubscribe = queue.subscribe(() => {});
  const saving = queue.enqueue(() => capture.promise);
  let destroyed = false;
  const release = queue.whenIdle().then(() => { destroyed = true; });
  unsubscribe(); // viewer unmounts before the worker has produced the bytes
  await tick();
  assert.equal(destroyed, false);
  capture.resolve(new Uint8Array([1, 2, 3]));
  await tick();
  assert.deepEqual(bodies, [[1, 2, 3]]);
  assert.equal(destroyed, false);
  upload.resolve(ok());
  assert.equal(await saving, true);
  await release;
  assert.equal(destroyed, true);
});

test("final edits made during an upload are saved in order after leaving", async () => {
  const upload = deferred(), bodies = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
    bodies.push(await bodyBytes(init));
    return bodies.length === 1 ? upload.promise : ok();
  });
  const pdf = document(), session = new PdfSaveSession(pdf, queue);
  pdf.value = 1;
  const saving = session.save();
  await tick();
  pdf.value = 2;
  void session.save(); // final capture during teardown, without waiting on upload
  pdf.value = 3; // queued bytes must already be a snapshot
  const pending = await queue.pendingBytes();
  assert.deepEqual([...pending], [2]);
  pending[0] = 99; // reopening/worker transfer cannot mutate the upload
  upload.resolve(ok());
  assert.equal(await saving, true);
  assert.deepEqual(bodies, [[1], [2]]);
});

test("busy Garden retries survive viewer unsubscribe and retain newer edits", async () => {
  const bodies = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
    bodies.push(await bodyBytes(init));
    return bodies.length === 1
      ? Response.json({ code: "GARDEN_MUTATION_BUSY", retryable: true, retryAfterMs: 10 }, { status: 409 })
      : ok();
  });
  const unsubscribe = queue.subscribe(() => {});
  const saving = queue.enqueue(async () => new Uint8Array([1]));
  void queue.enqueue(async () => new Uint8Array([2]));
  unsubscribe();
  assert.equal(await saving, true);
  assert.deepEqual(bodies, [[1], [1], [2]]);
  assert.equal(queue.snapshot.state, "saved");
});

test("failed uploads retain bytes and can be retried from outside the PDF", async () => {
  let offline = true;
  const bodies = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
    bodies.push(await bodyBytes(init));
    if (offline) throw new Error("Offline");
    return ok();
  });
  assert.equal(await queue.enqueue(async () => new Uint8Array([7])), false);
  assert.equal(queue.snapshot.state, "error");
  assert.deepEqual([...(await queue.pendingBytes())], [7]);
  let released = false;
  const release = queue.whenIdle().then(() => { released = true; });
  await tick();
  assert.equal(released, false);
  offline = false;
  assert.equal(await queue.flush(), true);
  await release;
  assert.deepEqual(bodies, [[7], [7]]);
  assert.equal(queue.pendingBytes(), null);
});

test("a worker serialization failure can retry without destroying the document", async () => {
  let attempts = 0;
  const queue = new PdfSaveQueue("/pdf", "Paper", async () => ok());
  assert.equal(await queue.enqueue(async () => {
    if (++attempts === 1) throw new Error("Serialization failed");
    return new Uint8Array([8]);
  }), false);
  assert.equal(await queue.flush(), true);
  assert.equal(attempts, 2);
});

test("closing releases the worker after every edit is captured, even during a blocked upload", async () => {
  const first = deferred(), last = deferred(), upload = deferred(), bodies = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
    bodies.push(await bodyBytes(init));
    return bodies.length === 1 ? upload.promise : ok();
  });
  const pdf = document(), session = new PdfSaveSession(pdf, queue);
  pdf.saveDocument = () => pdf.value === 1 ? first.promise : last.promise;
  pdf.value = 1;
  const saving = session.save();
  pdf.value = 2;
  void session.save();
  let released = false;
  void session.whenCaptured().then(() => { released = true; });
  last.resolve(new Uint8Array([2]));
  await tick();
  assert.equal(released, false);
  first.resolve(new Uint8Array([1]));
  await tick();
  assert.equal(released, true);
  assert.equal(queue.snapshot.state, "saving");
  assert.deepEqual(bodies, [[1]]);
  const copy = await queue.pendingBytes();
  assert.deepEqual([...copy], [2]);
  copy[0] = 77;
  upload.resolve(ok());
  assert.equal(await saving, true);
  assert.deepEqual(bodies, [[1], [2]]);
});

test("a serialization failure keeps only its own worker, then an offline retry needs bytes alone", async () => {
  let attempts = 0, offline = true;
  const bodies = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
    bodies.push(await bodyBytes(init));
    if (offline) throw new Error("Offline");
    return ok();
  });
  const pdf = document(), session = new PdfSaveSession(pdf, queue);
  pdf.saveDocument = async () => {
    if (++attempts === 1) throw new Error("Capture failed");
    return new Uint8Array([9]);
  };
  pdf.value = 9;
  assert.equal(await session.save(), false);
  let released = false;
  void session.whenCaptured().then(() => { released = true; });
  await tick();
  assert.equal(released, false);
  assert.deepEqual([...(await queue.pendingBytes())], [9]);
  assert.equal(released, true);
  assert.equal(await queue.flush(), false);
  assert.equal(queue.snapshot.state, "error");
  // A clean reopen of this URL has no snapshots to wait for.
  const reopened = new PdfSaveSession(document(), queue);
  let reopenedReleased = false;
  void reopened.whenCaptured().then(() => { reopenedReleased = true; });
  await tick();
  assert.equal(reopenedReleased, true);
  offline = false;
  assert.equal(await queue.flush(), true);
  assert.equal(attempts, 2);
  assert.deepEqual(bodies, [[9], [9]]);
});

test("earlier offline writes cannot block retries of later failed snapshots", async () => {
  for (const action of ["retry", "reopen"]) {
    let offline = true, attempts = 0;
    const bodies = [];
    const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
      if (offline) throw new Error("Offline");
      bodies.push(await bodyBytes(init));
      return ok();
    });
    assert.equal(await queue.enqueue(async () => new Uint8Array([1])), false);
    const pdf = document(), session = new PdfSaveSession(pdf, queue);
    pdf.saveDocument = async () => {
      if (++attempts === 1) throw new Error("Capture failed");
      return new Uint8Array([2]);
    };
    pdf.value = 2;
    assert.equal(await session.save(), false);
    let released = false;
    void session.whenCaptured().then(() => { released = true; });
    await tick();
    assert.equal(released, false);
    if (action === "retry") assert.equal(await queue.flush(), false);
    else assert.deepEqual([...(await queue.pendingBytes())], [2]);
    await tick();
    assert.equal(released, true, action);
    assert.equal(queue.snapshot.state, "error");
    offline = false;
    assert.equal(await queue.flush(), true);
    assert.equal(attempts, 2);
    assert.deepEqual(bodies, [[1], [2]]);
  }
});

test("unchanged pointer events do not save; edits and undo on the same ID do", async () => {
  const bodies = [];
  const queue = new PdfSaveQueue("/pdf", "Paper", async (_url, init) => {
    bodies.push(await bodyBytes(init));
    return ok();
  });
  const pdf = document(), session = new PdfSaveSession(pdf, queue);
  await session.save();
  assert.deepEqual(bodies, []);
  for (const value of [1, 1, 2, 0, 0]) { pdf.value = value; await session.save(); }
  assert.deepEqual(bodies, [[1], [2], [0]]);
});

test("independent PDFs do not wait for another document's upload", async () => {
  const held = deferred();
  const first = new PdfSaveQueue("/a", "A", () => held.promise);
  const second = new PdfSaveQueue("/b", "B", async () => ok());
  const saving = first.enqueue(async () => new Uint8Array([1]));
  assert.equal(await second.enqueue(async () => new Uint8Array([2])), true);
  assert.equal(first.snapshot.state, "saving");
  held.resolve(ok());
  await saving;
});
