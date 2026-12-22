import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { RecallClient } from "../src/lib/recall/client.ts";

async function localRecorderFixture(t, respond, requestTimeoutMs = 200) {
  const server = http.createServer(respond);
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return new RecallClient({
    baseUrl: "http://127.0.0.1:" + server.address().port, apiKey: "test-fixture",
    healthTimeoutMs: 200, requestTimeoutMs,
  });
}

test("parallel Recall topics wait for the recorder independently without sharing queries or credentials", async t => {
  let active = 0, rejected = 0;
  const client = await localRecorderFixture(t, (req, res) => {
    if (active) {
      rejected++;
      res.writeHead(503, { "Retry-After": "1" });
      return res.end();
    }
    active++;
    const query = new URL(req.url, "http://localhost").searchParams.get("q");
    setTimeout(() => {
      active--;
      res.end(JSON.stringify({ data: [{ content: { text: query + ":" + req.headers.authorization } }] }));
    }, 25);
  }, 1500);
  const topics = ["recent", "next", "other"];
  const results = await Promise.all(topics.map(query =>
    new RecallClient({ ...client.config, apiKey: query }).search({ query })));
  assert.equal(rejected, 0);
  assert.deepEqual(results.map(page => page.hits[0].text), topics.map(q => q + ":Bearer " + q));
});

test("a queued search expires without reaching the recorder or blocking health, controls and later searches", async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const paths = [];
  const client = await localRecorderFixture(t, async (req, res) => {
    const route = new URL(req.url, "http://localhost");
    const q = route.searchParams.get("q");
    paths.push(q || route.pathname);
    if (q === "slow") { started.resolve(); await release.promise; }
    res.end('{"status":"healthy","data":[]}');
  }, 3000);
  const slow = client.search({ query: "slow" });
  await started.promise;
  try {
    const urgent = new RecallClient({ ...client.config, requestTimeoutMs: 125 });
    const expired = assert.rejects(urgent.search({ query: "private" }), {
      code: "engine_busy", retryable: true, httpStatus: 503,
    });
    assert.equal((await client.health()).status, "healthy");
    await client.setAudioCapture(false);
    await expired;
  } finally { release.resolve(); await slow; }
  await client.search({ query: "next" });
  assert.deepEqual(paths, ["slow", "/health", "/audio/stop", "next"]);
});

test("a full search queue rejects excess work and recovers when the active search fails", async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const order = [];
  const client = await localRecorderFixture(t, async (req, res) => {
    const name = new URL(req.url, "http://localhost").searchParams.get("q");
    order.push(name);
    if (name === "blocked") {
      started.resolve();
      await release.promise;
      res.writeHead(401);
    }
    res.end('{"data":[]}');
  }, 3000);
  const first = assert.rejects(client.search({ query: "blocked" }), { code: "engine_auth_failed" });
  await started.promise;
  const names = Array.from({ length: 12 }, (_, i) => String(i));
  const queued = Promise.all(names.map(query => client.search({ query })));
  try {
    await assert.rejects(client.search({ query: "extra" }), { code: "engine_busy" });
    const other = await localRecorderFixture(t, (_req, res) => res.end('{"data":[]}'));
    await other.search({});
  } finally { release.resolve(); await first; await queued; }
  await client.search({ query: "after" });
  assert.deepEqual(order, ["blocked", ...names, "after"]);
});

test("a busy recorder can signal one delayed retry without keeping the first body open", async t => {
  const times = [];
  let closed = false;
  const client = await localRecorderFixture(t, (_req, res) => {
    times.push(performance.now());
    if (times.length === 1) {
      res.once("close", () => { closed = true; });
      res.writeHead(503, { "Retry-After": "1" });
      res.write("sensitive error");
    } else res.end('{"data":[]}');
  }, 3000);
  assert.deepEqual((await client.search({})).hits, []);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 980);
  assert.ok(closed);
});

test("only explicit search overload retries, within its original budget and without logging search text", async t => {
  const calls = [];
  const client = await localRecorderFixture(t, (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const q = url.searchParams.get("q");
    calls.push(q || url.pathname);
    const headers = q === "private-filter" ? {} : { "Retry-After": q === "private-long" ? "10" : "0" };
    res.writeHead(q === "private-auth" ? 401 : 503, headers);
    res.end("sensitive response");
  }, 350);
  for (const [query, code] of [
    ["private-long", "engine_busy"], ["private-overload", "engine_busy"],
    ["private-auth", "engine_auth_failed"], ["private-filter", "engine_rejected"],
  ]) {
    await assert.rejects(client.search({ query }), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /sensitive|private/);
      return true;
    });
  }
  await assert.rejects(client.setAudioCapture(true), { code: "engine_rejected" });
  assert.deepEqual(calls, ["private-long", "private-overload", "private-overload", "private-auth", "private-filter", "/audio/start"]);
});

test("the Recall health deadline covers a stalled response body and the next probe succeeds", async t => {
  let slow = true;
  const client = await localRecorderFixture(t, (_request, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (!slow) return res.end('{"status":"healthy"}');
    res.write('{"status":');
    const timer = setTimeout(() => res.end('"healthy"}'), 750);
    res.once("close", () => clearTimeout(timer));
  });
  await assert.rejects(client.health(), { code: "engine_unavailable" });
  slow = false;
  assert.equal((await client.health()).status, "healthy");
});

for (const declaredLength of [true, false]) {
  test("Recall bounds a large health reply " + (declaredLength ? "with" : "without") + " Content-Length", async t => {
    let first = true;
    const body = JSON.stringify({ status: "healthy", message: "x".repeat(1024 * 1024) });
    const client = await localRecorderFixture(t, (_request, res) => {
      if (!first) return res.end('{"status":"healthy"}');
      first = false;
      if (declaredLength) res.setHeader("content-length", Buffer.byteLength(body));
      res.write(body.slice(0, 1000));
      res.end(body.slice(1000));
    });
    await assert.rejects(client.health(), { code: "engine_rejected" });
    assert.equal((await client.health()).status, "healthy");
  });
}

test("the Recall health limit counts decoded bytes in a compressed reply", async t => {
  const body = gzipSync(JSON.stringify({ status: "healthy", message: "x".repeat(1024 * 1024) }));
  const client = await localRecorderFixture(t, (_request, res) => {
    res.writeHead(200, { "content-encoding": "gzip", "content-length": body.length });
    res.end(body);
  });
  await assert.rejects(client.health(), { code: "engine_rejected" });
});

test("Recall accepts history at the byte limit and cancels an oversized streaming page", async t => {
  const maximum = 16 * 1024 * 1024;
  const json = Buffer.from('{"data":[{"content":{"text":"café 雪"}}]}');
  const padding = Buffer.alloc(maximum - json.length, 32);
  const closed = Promise.withResolvers();
  let oversize = true;
  const client = await localRecorderFixture(t, (_request, res) => {
    if (oversize) {
      res.once("close", closed.resolve);
      res.write(padding);
      res.write(json);
      res.write(" ");
      return;
    }
    res.write(padding);
    res.end(json);
  }, 5000);
  await assert.rejects(client.search({}), { code: "engine_rejected" });
  let timer;
  try {
    await Promise.race([closed.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Oversized history reply stayed open")), 1000);
    })]);
  } finally { clearTimeout(timer); }
  oversize = false;
  assert.equal((await client.search({})).hits[0].text, "café 雪");
});

for (const [status, code] of [[401, "engine_auth_failed"], [503, "engine_rejected"]]) {
  test("Recall releases an unread HTTP " + status + " response", async t => {
    const closed = Promise.withResolvers();
    const client = await localRecorderFixture(t, (_request, res) => {
      res.once("close", closed.resolve);
      res.writeHead(status);
      res.write("fixture error");
    });
    await assert.rejects(client.health(), { code });
    let timer;
    try {
      await Promise.race([closed.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Recorder socket still held by the client")), 500);
      })]);
    } finally { clearTimeout(timer); }
  });
}

test("Recall reads the meeting and transcript arrays emitted by the bundled engine", async t => {
  const start = "2026-01-05T13:00:00Z";
  const client = await localRecorderFixture(t, (req, res) => {
    const body = req.url.includes("/transcript")
      ? [{ transcript: "Fixture words", speakerName: "Fixture speaker", capturedAt: start }]
      : [{ id: 17, meeting_start: start, meeting_app: "Fixture app" }];
    res.end(JSON.stringify(body));
  });
  const meetings = await client.meetings({});
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0].id, 17);
  assert.equal(meetings[0].startedAt, start);
  assert.equal(meetings[0].app, "Fixture app");
  assert.deepEqual(await client.meetingTranscript(17), [
    { speaker: "Fixture speaker", text: "Fixture words", timestamp: start },
  ]);
});

test("wrapped meeting history remains readable when an older response has a missing row", async t => {
  const client = await localRecorderFixture(t, (req, res) => {
    res.end(JSON.stringify(req.url.includes("/transcript")
      ? { segments: [null, { speaker_name: "a", transcription: "b", start_time: "c" }] }
      : { meetings: [null, { id: 18, title: "fixture" }] }));
  });
  assert.deepEqual((await client.meetings({})).map(row => row.id), [18]);
  assert.deepEqual(await client.meetingTranscript(18), [{ speaker: "a", text: "b", timestamp: "c" }]);
});

test("a null response to a Recall read is a typed engine error", async t => {
  const client = await localRecorderFixture(t, (_req, res) => res.end("null"));
  for (const read of [
    () => client.health(), () => client.search({}), () => client.meetings({}),
    () => client.meeting(1), () => client.meetingTranscript(1),
    () => client.audioDevices(), () => client.monitors(), () => client.frameContext(1),
    () => client.activitySummary({ startTime: "yesterday", endTime: "today" }),
  ]) await assert.rejects(read(), { code: "engine_rejected" });
});
