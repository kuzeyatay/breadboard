// The dashboard's half of the loopback contract, against a fake sidecar.
//
// A real Python service is not needed to pin the thing that matters: every way
// the sidecar can fail to answer maps onto exactly one reason the dialog knows
// how to render, and none of them ever becomes "try somewhere else". The fake
// below answers on a free loopback port with a throwaway secret, so these tests
// run on a checkout that has never done the humanizer setup.

import assert from "node:assert/strict";
import http from "node:http";
import test, { after, before } from "node:test";

const service = await import("../src/lib/humanizer/service.ts");

let server;
let baseUrl;
/** What the fake answers next. Each test sets this. */
let respond = () => ({ status: 200, body: {} });
const seen = [];

before(async () => {
  server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      seen.push({
        path: request.url,
        method: request.method,
        authorization: request.headers.authorization ?? "",
        body: raw ? JSON.parse(raw) : null,
      });
      const answer = respond(seen[seen.length - 1], response);
      if (!answer) return; // the handler took over (used by the timeout test)
      const payload = Object.hasOwn(answer, "raw")
        ? answer.raw
        : JSON.stringify(answer.body);
      response.writeHead(answer.status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      });
      response.end(payload);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
});

function env(overrides = {}) {
  return {
    HUMANIZER_SERVICE_URL: baseUrl,
    HUMANIZER_SERVICE_SECRET: "loopback-test-secret",
    ...overrides,
  };
}

function checkBody(overrides = {}) {
  return {
    detectorAvailable: true,
    target: 0.5,
    overall: { original: 0.99, rewrite: 0.2 },
    paragraphs: [
      {
        index: 0,
        kind: "prose",
        opening: "The system is a real step up.",
        words: 30,
        aiLikelihood: { original: 0.99, rewrite: 0.2 },
        flags: [{ severity: "fact", code: "literal_removed", message: "missing", values: ["World Health Organization"] }],
      },
    ],
    documentFlags: [],
    revise: [0],
    review: [],
    done: false,
    detector: { model: "desklib AI-text detector v1.01", revision: "x", device: "cuda", unavailable: null },
    ...overrides,
  };
}

test("rewrites run the /humanize loop; text with nothing to rewrite calls nothing", async () => {
  // The loop itself is covered in humanizer-loop.test.mjs.
  seen.length = 0;
  const result = await service.humanizerRewrite({ requestId: "req-1", text: "hello" }, env());
  assert.equal(result.ok, true);
  assert.equal(result.rewrittenText, "hello");
  assert.equal(seen.length, 0);
  const off = await service.humanizerRewrite({ requestId: "req-2", text: "hello" }, env({ HUMANIZER_MODE: "disabled" }));
  assert.equal(off.reason, "disabled");
});

test("a check sends both texts with the bearer and returns the report", async () => {
  seen.length = 0;
  respond = () => ({ status: 200, body: checkBody() });
  const result = await service.humanizerCheck({ original: "Before.", rewrite: "After." }, env());
  assert.equal(result.ok, true);
  assert.deepEqual(result.report.revise, [0]);
  assert.equal(result.report.paragraphs[0].flags[0].values[0], "World Health Organization");
  assert.equal(seen[0].path, "/check");
  assert.equal(seen[0].authorization, "Bearer loopback-test-secret");
  assert.deepEqual(seen[0].body, { original: "Before.", rewrite: "After." });
});

test("a sidecar that is not running is unavailable", async () => {
  const result = await service.humanizerCheck(
    { original: "a", rewrite: "b" },
    env({ HUMANIZER_SERVICE_URL: "http://127.0.0.1:1" }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unavailable");
});

test("invalid input is reported as such", async () => {
  respond = () => ({ status: 422, body: { error: "invalid_request", detail: "too long" } });
  const result = await service.humanizerCheck({ original: "a", rewrite: "b" }, env());
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid_input");
});

test("a malformed report is a failure, not a pass", async () => {
  respond = () => ({ status: 200, body: { done: true } });
  const result = await service.humanizerCheck({ original: "a", rewrite: "b" }, env());
  assert.equal(result.ok, false);
  assert.equal(result.reason, "failed");
});

test("a sidecar that never answers times out rather than hanging", async () => {
  respond = (_request, response) => {
    response.setTimeout(0);
    return null;
  };
  const result = await service.humanizerCheck(
    { original: "a", rewrite: "b" },
    env({ BREADBOARD_HUMANIZER_TIMEOUT_MS: "5000" }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timeout");
});

test("disabled mode never touches the network", async () => {
  seen.length = 0;
  const result = await service.humanizerCheck(
    { original: "a", rewrite: "b" },
    env({ HUMANIZER_MODE: "disabled" }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "disabled");
  assert.equal(seen.length, 0);
  assert.equal((await service.humanizerHealth(env({ HUMANIZER_MODE: "disabled" }))).status, "unreachable");
  assert.equal(seen.length, 0);
});

test("health reports the model state without loading anything", async () => {
  respond = () => ({
    status: 200,
    body: {
      status: "ok",
      modelState: "not_installed",
      serviceVersion: "1.0.0",
      pythonVersion: "3.13.1",
      torchVersion: "2.6.0",
      transformersVersion: "4.44.2",
      cudaVersion: "12.4",
      modelId: "cive202/humanize-ai-text-bart-large",
      modelRevision: "main",
      device: "cpu",
      dtype: "unknown",
      modelLoaded: false,
      modelInstalled: false,
      busy: false,
      detail: "",
    },
  });
  const health = await service.humanizerHealth(env());
  assert.equal(health.status, "ok");
  assert.equal(health.modelState, "not_installed");
  assert.equal(health.modelInstalled, false);
  assert.equal(health.modelRevision, "main");
});

test("an unreachable sidecar reports a state rather than throwing", async () => {
  const health = await service.humanizerHealth(env({ HUMANIZER_SERVICE_URL: "http://127.0.0.1:1" }));
  assert.equal(health.status, "unreachable");
  assert.equal(health.modelState, "unknown");
});

test("a check waits while the detector downloads, then returns the real scores", async () => {
  const installing = checkBody({
    detectorAvailable: false,
    detector: { model: "d", revision: "x", device: "", unavailable: { error: "detector_installing", detail: "Downloading.", retryAfterSeconds: 15 } },
  });
  const answers = [installing, installing, checkBody()];
  let calls = 0;
  respond = () => ({ status: 200, body: answers[Math.min(calls++, answers.length - 1)] });
  const slept = [];
  const result = await service.humanizerCheckWhenReady({ original: "a", rewrite: "b" }, env(), { sleep: async (ms) => { slept.push(ms); } });
  assert.equal(result.ok, true);
  assert.equal(result.report.detectorAvailable, true);
  assert.deepEqual(slept, [15_000, 15_000]);

  // A failed install is not waited on, and the wait has a budget.
  calls = 0;
  respond = () => ({ status: 200, body: checkBody({ detectorAvailable: false,
    detector: { model: "d", revision: "x", device: "", unavailable: { error: "detector_install_failed", detail: "No space." } } }) });
  slept.length = 0;
  await service.humanizerCheckWhenReady({ original: "a", rewrite: "b" }, env(), { sleep: async (ms) => { slept.push(ms); } });
  assert.deepEqual(slept, []);
  respond = () => ({ status: 200, body: installing });
  const capped = await service.humanizerCheckWhenReady({ original: "a", rewrite: "b" }, env(), { maxWaitMs: 40_000, sleep: async (ms) => { slept.push(ms); } });
  assert.deepEqual(slept, [15_000, 15_000]);
  assert.equal(capped.report.detectorAvailable, false);
});

test("a downloading detector is presented as pending, a failed one as something to tell", async () => {
  const { presentHumanizerCheck } = await import("../src/lib/humanizer/check-presentation.ts");
  const base = { ...checkBody(), detectorAvailable: false, revise: [], done: true };
  const pending = presentHumanizerCheck({ ...base,
    detector: { model: "d", revision: "x", device: "", unavailable: { error: "detector_installing", detail: "Downloading.", retryAfterSeconds: 15 } } });
  assert.deepEqual(pending.pending, { detail: "Downloading.", retryAfterSeconds: 15 });
  assert.equal(pending.tell_the_user, undefined);
  const failed = presentHumanizerCheck({ ...base,
    detector: { model: "d", revision: "x", device: "", unavailable: { error: "detector_install_failed", detail: "No space." } } });
  assert.equal(failed.pending, undefined);
  assert.match(failed.tell_the_user, /did not run \(No space\.\)/);
});
