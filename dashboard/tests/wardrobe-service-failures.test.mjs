import assert from "node:assert/strict";
import test from "node:test";
import { fetchAsset, getJob, waitForStage } from "../src/lib/wardrobe/client.ts";

test("the Wardrobe stage deadline covers a stalled request and a long polling interval", async (t) => {
  const pending = { metadata:{name:"coat"}, stages:{garment:{status:"processing"}} };
  const fetch = t.mock.method(globalThis, "fetch");
  for (const stall of [true, false]) {
    let requests = 0;
    let activeSignal;
    fetch.mock.mockImplementation(async (_url, { signal }) => {
      activeSignal = signal;
      requests++;
      if (!stall) return Response.json(pending);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ ...pending, stages:{garment:{status:"review"}} })), 500);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, {once:true});
      });
    });
    const started = performance.now();
    await assert.rejects(waitForStage({
      baseUrl:"http://127.0.0.1:1", jobId:"job_test", stage:"garment", timeoutMs:40, pollMs:800, aborted:() => false,
    }), error => error.status === 504);
    assert.ok(performance.now() - started < 450);
    assert.equal(requests, 1);
    if (stall) assert.equal(activeSignal.aborted, true);
  }
});

test("Wardrobe preserves non-JSON service errors and discards oversized or unused error bodies", async (t) => {
  let response = new Response("worker offline", { status:503 });
  t.mock.method(globalThis, "fetch", async () => response);
  await assert.rejects(getJob("http://127.0.0.1:1", "fixture"), error => error.status === 503);
  response = Response.json({ error:"still warming" }, { status:409 });
  await assert.rejects(getJob("http://127.0.0.1:1", "fixture"), error => error.status === 409 && error.message === "still warming");
  for (const asset of [true, false]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(32 * 1024)); },
      cancel() { cancelled = true; },
    });
    response = new Response(body, { status:503 });
    const request = asset ? fetchAsset("http://127.0.0.1:1", "/image.png") : getJob("http://127.0.0.1:1", "fixture");
    await assert.rejects(request, error => error.status === 503);
    assert.equal(cancelled, true);
  }
});

test("Wardrobe accepts a settled stage without optional display data and reports a missing stage", async (t) => {
  let result = { stages: { garment: { status:"review" } } };
  t.mock.method(globalThis, "fetch", async () => Response.json(result));
  const stage = { baseUrl:"http://127.0.0.1:1", jobId:"job_test", stage:"garment", timeoutMs:500, aborted:() => false };
  assert.deepEqual(await waitForStage(stage), result);
  result = null;
  await assert.rejects(waitForStage(stage), error => error.status === 502);
});
