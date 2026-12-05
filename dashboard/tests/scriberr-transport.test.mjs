import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ScriberrClient } from "../src/lib/scriberr/client.ts";

async function localService(t, respond, options = {}) {
  const server = http.createServer(respond);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return new ScriberrClient({
    baseUrl: "http://127.0.0.1:" + server.address().port,
    apiToken: "fixture",
    requestTimeoutMs: 200,
    ...options,
  });
}

function partialResponse(res, status, prefix, suffix) {
  const closed = once(res, "close");
  res.writeHead(status, { "content-type": "application/json" });
  res.write(prefix);
  const timer = setTimeout(() => res.end(suffix), 1200);
  res.once("close", () => clearTimeout(timer));
  return closed;
}

async function assertReleased(closed) {
  let timer;
  try {
    await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Scriberr response was left open")), 450);
    })]);
  } finally { clearTimeout(timer); }
}

test("a stalled Scriberr status body times out and a subsequent job can finish", async t => {
  let closed;
  const client = await localService(t, (req, res) => {
    if (req.url.includes("/slow/")) {
      closed = partialResponse(res, 200, '{"id":"slow",', '"status":"completed"}');
    } else res.end('{"id":"next","status":"completed"}');
  });
  await assert.rejects(client.getJobStatus("slow"), { code: "scriberr_unavailable" });
  await assertReleased(closed);
  assert.equal((await client.getJobStatus("next")).status, "completed");
});

for (const [label, status, action] of [
  ["health", 200, client => client.healthCheck()],
  ["missing job cleanup", 404, client => client.deleteJob("missing")],
  ["cancellation of a finished job", 400, client => client.killJob("finished")],
  ["rejected credentials", 403, client => assert.rejects(client.getJobStatus("test"), { code: "scriberr_auth_failed" })],
]) {
  test("Scriberr releases the unread response for " + label, async t => {
    let closed;
    const client = await localService(t, (_req, res) => {
      closed = partialResponse(res, status, "{", "}");
    });
    await action(client);
    await assertReleased(closed);
  });
}

test("Scriberr releases an expired-token response before retrying with the new token", async t => {
  let logins = 0;
  let closed;
  const client = await localService(t, (req, res) => {
    if (req.url.endsWith("/login")) return res.end(JSON.stringify({ token: "fixture-" + ++logins }));
    if (req.headers.authorization === "Bearer fixture-1") {
      closed = partialResponse(res, 401, "{", "}");
    } else res.end('{"id":"renewed","status":"completed"}');
  }, { apiToken: null, username: "fixture", password: "fixture" });
  assert.equal((await client.getJobStatus("renewed")).id, "renewed");
  assert.equal(logins, 2);
  await assertReleased(closed);
});

for (const stage of ["login", "upload"]) {
  test("cancelling an audio upload releases a pending " + stage + " body", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scriberr-transport-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, "fixture.wav");
    await fs.writeFile(filePath, "RIFF----WAVE");
    const controller = new AbortController();
    let closed;
    let uploads = 0;
    const client = await localService(t, (req, res) => {
      if (req.url.endsWith("/login") && stage === "upload") return res.end('{"token":"fixture"}');
      if (req.url.endsWith("/upload")) uploads++;
      closed = partialResponse(res, 200, "{", "}");
      setTimeout(() => controller.abort(), 50);
    }, { apiToken: null, username: "fixture", password: "fixture", requestTimeoutMs: 2000 });
    await assert.rejects(client.uploadAudio({ filePath, filename: "fixture.wav", signal: controller.signal }), {
      code: "cancelled",
    });
    await assertReleased(closed);
    assert.equal(uploads, stage === "upload" ? 1 : 0);
  });
}
