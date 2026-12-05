import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import {
  awaitComfyUiImages, comfyUiCapabilities, comfyUiReachable, queueComfyUiPrompt, readComfyUiImage,
} from "../src/lib/comfyui/client.ts";

async function localRenderer(t, respond) {
  const server = http.createServer(respond);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return "http://127.0.0.1:" + server.address().port;
}

const image = { filename: "fixture.png", type: "output", subfolder: "" };

test("ComfyUI rejects an oversized image from headers before receiving its pixels", async t => {
  const url = await localRenderer(t, (_req, res) => {
    res.setHeader("content-length", String(32 * 1024 * 1024 + 1));
    res.writeHead(200);
    res.write("a");
  });
  await assert.rejects(readComfyUiImage(url, image, 500), { code: "comfyui_response_too_large" });
});

test("ComfyUI reads a bounded diagnostic prefix even if the rest of the response stalls", async t => {
  const url = await localRenderer(t, (_req, res) => delayedBody(res, 503, "x".repeat(4096), "tail"));
  const start = performance.now();
  await assert.rejects(queueComfyUiPrompt(url, {}, "fixture"), error =>
    error.status === 503 && error.code === "comfyui_request_failed" && error.message === "x".repeat(400));
  assert.ok(performance.now() - start < 1000, "the client waited for the diagnostic tail");
});

test("ComfyUI releases the sibling probes if a required capability fails", async t => {
  const streams = [];
  const closed = Promise.withResolvers();
  const url = await localRenderer(t, (req, res) => {
    streams.push([req.url, res]);
    if (streams.length !== 3) return;
    let remaining = 2;
    for (const [path, response] of streams) {
      if (path.endsWith("KSampler")) response.end("invalid json");
      else {
        response.once("close", () => { if (--remaining === 0) closed.resolve(); });
        delayedBody(response, 200, "{", "}");
      }
    }
  });
  await assert.rejects(comfyUiCapabilities(url), { code: "comfyui_invalid_response" });
  let timer;
  try {
    await Promise.race([closed.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("a sibling probe was left open")), 550);
    })]);
  } finally { clearTimeout(timer); }
});

function delayedBody(response, status, prefix, suffix) {
  response.writeHead(status);
  response.write(prefix);
  const timer = setTimeout(() => response.end(suffix), 1200);
  response.once("close", () => clearTimeout(timer));
}

test("the image download deadline covers its body and a second download can succeed", async t => {
  let slow = true;
  const url = await localRenderer(t, (_req, res) => {
    if (slow) delayedBody(res, 200, "a", "b");
    else res.end("ab");
  });
  await assert.rejects(readComfyUiImage(url, image, 200), { code: "comfyui_unreachable" });
  slow = false;
  assert.deepEqual(await readComfyUiImage(url, image), Buffer.from("ab"));
});

for (const [label, status, action] of [
  ["health probe", 200, url => comfyUiReachable(url)],
  ["missing image", 404, url => assert.rejects(readComfyUiImage(url, image), { code: "comfyui_image_unreadable" })],
]) {
  test("ComfyUI closes an unread response after a " + label, async t => {
    const closed = Promise.withResolvers();
    const url = await localRenderer(t, (_req, res) => {
      res.once("close", closed.resolve);
      delayedBody(res, status, "a", "b");
    });
    await action(url);
    let timer;
    try {
      await Promise.race([closed.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("ComfyUI socket still open")), 450);
      })]);
    } finally { clearTimeout(timer); }
  });
}

for (const cancel of [false, true]) {
  test("a stalled history poll honors " + (cancel ? "caller cancellation" : "the render deadline"), async t => {
    const controller = new AbortController();
    const url = await localRenderer(t, (_req, res) => {
      delayedBody(res, 200, '{"test":{"status":{"completed":true},"outputs":{"n":{"images":',
        JSON.stringify([image]) + '}}}}');
      if (cancel) setTimeout(() => controller.abort(), 50);
    });
    await assert.rejects(awaitComfyUiImages(url, "test", {
      timeoutMs: cancel ? 3000 : 200, signal: controller.signal,
    }), { code: cancel ? "comfyui_generation_cancelled" : "comfyui_generation_timeout" });
  });
}

for (const completed of [true, false]) {
  test("a job leaving the ComfyUI queue is reported as " + (completed ? "completed" : "lost"), async t => {
    let queueReads = 0;
    const url = await localRenderer(t, (req, res) => {
      if (req.url === "/queue") {
        queueReads++;
        return res.end(JSON.stringify({
          queue_running: queueReads === 1 ? [[1, "test", {}, {}, []]] : [],
          queue_pending: [],
        }));
      }
      const history = completed && queueReads >= 2
        ? { test: { status: { completed: true }, outputs: { saved: { images: [image] } } } }
        : {};
      res.end(JSON.stringify(history));
    });
    const result = awaitComfyUiImages(url, "test", { timeoutMs: 6500 });
    if (completed) assert.deepEqual(await result, [image]);
    else await assert.rejects(result, { code: "comfyui_job_lost" });
    assert.equal(queueReads, 2);
  });
}

test("a restart immediately after ComfyUI accepts a job is reported before the render deadline", async t => {
  let queueReads = 0;
  const url = await localRenderer(t, (req, res) => {
    if (req.url === "/prompt") return res.end(JSON.stringify({ prompt_id: "accepted" }));
    if (req.url === "/queue") {
      queueReads++;
      return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
    }
    res.end("{}");
  });
  const id = await queueComfyUiPrompt(url, {}, "fixture");
  await assert.rejects(awaitComfyUiImages(url, id, { timeoutMs: 4800 }), { code: "comfyui_job_lost" });
  assert.equal(queueReads, 2);
});

for (const cancel of ["caller", "deadline"]) {
  test("an owned ComfyUI render cancels only its own job on " + cancel, async t => {
    const id = "39b51bb9-376f-481e-b673-9c102a1e4375";
    const actions = [];
    const controller = new AbortController();
    const url = await localRenderer(t, (req, res) => {
      if (req.method === "POST") {
        actions.push(req.url);
        return res.end(JSON.stringify({ cancelled: true }));
      }
      if (cancel === "caller") controller.abort();
      res.end("{}");
    });
    await assert.rejects(awaitComfyUiImages(url, id, {
      signal: controller.signal, timeoutMs: cancel === "caller" ? 3500 : 150, cancelOnAbort: true,
    }), { code: cancel === "caller" ? "comfyui_generation_cancelled" : "comfyui_generation_timeout" });
    assert.deepEqual(actions, [`/api/jobs/${id}/cancel`]);
  });
}

test("a legacy ComfyUI server removes only the owned pending job after cancellation", async t => {
  const actions = [];
  const url = await localRenderer(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    actions.push([req.method, req.url, body ? JSON.parse(body) : null]);
    res.statusCode = req.url === "/queue" ? 200 : 404;
    res.end();
  });
  const signal = AbortSignal.abort();
  await assert.rejects(awaitComfyUiImages(url, "one", { timeoutMs: 2000, signal }), { code: "comfyui_generation_cancelled" });
  assert.deepEqual(actions, []);
  await assert.rejects(awaitComfyUiImages(url, "one", { timeoutMs: 2000, signal, cancelOnAbort: true }), { code: "comfyui_generation_cancelled" });
  assert.deepEqual(actions, [["POST", "/api/jobs/one/cancel", null], ["POST", "/queue", { delete: ["one"] }]]);
});

test("a briefly missing job can still complete when the queue becomes unavailable", async t => {
  let queueReads = 0;
  const url = await localRenderer(t, (req, res) => {
    if (req.url === "/queue") {
      queueReads++;
      res.statusCode = queueReads === 2 ? 503 : 200;
      return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
    }
    res.end(JSON.stringify(queueReads >= 3
      ? { test: { status: { completed: true }, outputs: { saved: { images: [image] } } } }
      : {}));
  });
  assert.deepEqual(await awaitComfyUiImages(url, "test", { timeoutMs: 8000 }), [image]);
});
