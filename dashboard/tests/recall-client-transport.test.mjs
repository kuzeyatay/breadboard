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
