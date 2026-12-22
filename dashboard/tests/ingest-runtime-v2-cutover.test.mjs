import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const dashboardRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function ssePayloads(response) {
  const text = await response.text();
  return text
    .split("\n\n")
    .map((block) => block.replace(/^data:\s?/u, "").trim())
    .filter(Boolean);
}

test("the ingestion route is a thin Runtime V2 compatibility adapter", () => {
  const route = fs.readFileSync(
    path.join(dashboardRoot, "src", "app", "api", "ingest", "route.ts"),
    "utf8",
  );
  assert.match(route, /requireUserId/u);
  assert.match(route, /parseIngestUpload/u);
  assert.match(route, /submitRuntimeJob/u);
  assert.match(route, /inputUploads:\s*\[\{ uploadId:/u);
  assert.match(route, /createRuntimeIngestSseResponse/u);
  assert.doesNotMatch(
    route,
    /runIngest|withCapabilityLease|child_process|\bspawn\s*\(|\bfork\s*\(|adm-zip|pdf-parse|arrayBuffer\s*\(/u,
  );
  assert.doesNotMatch(
    route,
    /requestPayload[\s\S]{0,300}(?:"bytes"\s*:|buffer\s*:|base64\s*:|filePath\s*:)/iu,
  );

  const compatibility = fs.readFileSync(
    path.join(
      dashboardRoot,
      "src",
      "lib",
      "runtime-v2",
      "ingest-compatibility.ts",
    ),
    "utf8",
  );
  assert.match(compatibility, /replayRuntimeJobEvents/u);
  assert.match(compatibility, /readRuntimeJobOutput/u);
  assert.match(compatibility, /JOB_OUTPUT_NOT_READY/u);
  assert.match(compatibility, /data: \[DONE\]/u);
  assert.doesNotMatch(compatibility, /child_process|runIngest|withCapabilityLease/u);
});

test("post-validation Runtime failures preserve one error then one DONE SSE terminal", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createIngestErrorSseResponse } = await import(
    "../src/lib/runtime-v2/ingest-compatibility.ts"
  );
  const event = {
    type: "error",
    error: "Windows commit reserve cannot be preserved.",
    code: "BREADBOARD_RESOURCE_EXHAUSTED",
    resource: "windows_commit",
    requiredHeadroomMb: 8192,
    availableHeadroomMb: 5632,
    retryable: false,
    durationMs: 17,
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      estimated: false,
      startedCalls: 0,
      completedCalls: 0,
      reportedCalls: 0,
      unreportedCalls: 0,
      inFlightCalls: 0,
      model: "selected-model",
    },
  };
  const response = createIngestErrorSseResponse(event);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const payloads = await ssePayloads(response);
  assert.equal(payloads.length, 2);
  assert.deepEqual(JSON.parse(payloads[0]), event);
  assert.equal(payloads[1], "[DONE]");
});

test("terminal admission denial preserves closed Windows commit evidence", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import(
    "../src/lib/runtime-v2/ingest-compatibility.ts"
  );
  const evidence = {
    resource: "windows_commit",
    requiredHeadroomMb: 8192,
    availableHeadroomMb: 4096,
    retryable: false,
  };
  const job = {
    jobId: "job_ingest_denied",
    jobType: "document-ingestion",
    workerKind: "document-ingestion-node",
    resourceClass: "document-processing",
    state: "resource_exhausted",
    stage: null,
    attempt: 0,
    workerInstanceId: null,
    gardenId: "garden-1",
    conversationId: null,
    createdAt: 100,
    startedAt: null,
    updatedAt: 101,
    finishedAt: 101,
    lastHeartbeatAt: null,
    lastWorkerSequence: 0,
    progressCurrent: 0,
    progressTotal: 0,
    failureCode: "BREADBOARD_RESOURCE_EXHAUSTED",
    failureMessage: "Runtime job execution failed.",
    resourceExhaustion: evidence,
    cancellationRequested: false,
  };
  const control = {
    async replay(_authority, _jobId, after) {
      return {
        jobId: job.jobId,
        after,
        nextAfter: after,
        terminal: true,
        hasMore: false,
        events: [],
      };
    },
    async inspect() {
      return job;
    },
    async readOutput() {
      throw new Error("terminal admission denial has no worker output");
    },
  };
  const response = createRuntimeIngestSseResponse({
    authority: { userId: 42, gardenId: "garden-1", conversationId: null },
    job,
    model: "selected-model",
    startedAt: Date.now(),
    parseWithVlm: true,
    control,
  });
  const payloads = await ssePayloads(response);
  assert.equal(payloads.length, 2);
  const { error, ...rest } = JSON.parse(payloads[0]);
  assert.deepEqual(
    { ...rest, durationMs: 0, tokenUsage: null },
    {
      type: "error",
      code: "BREADBOARD_RESOURCE_EXHAUSTED",
      ...evidence,
      durationMs: 0,
      tokenUsage: null,
    },
  );
  // The sanitized control-plane message never reaches the upload dialog for a
  // memory denial; the closed headroom evidence and the VLM option are named.
  assert.match(error, /8\.0 GB required/u);
  assert.match(error, /4\.0 GB available/u);
  assert.match(error, /VLM OCR/u);
  assert.match(error, /paging file/u);
  assert.doesNotMatch(error, /Runtime job execution failed/u);
  assert.equal(payloads[1], "[DONE]");

  // A recovered stream does not know which parse option was chosen and a
  // service denial may carry no evidence at all; both still get a remedy.
  const recovered = createRuntimeIngestSseResponse({
    authority: { userId: 42, gardenId: "garden-1", conversationId: null },
    job: { ...job, resourceExhaustion: null },
    model: "selected-model",
    startedAt: Date.now(),
    control: { ...control, async inspect() { return { ...job, resourceExhaustion: null }; } },
  });
  const recoveredError = JSON.parse((await ssePayloads(recovered))[0]).error;
  assert.match(recoveredError, /could not reserve enough memory/u);
  assert.match(recoveredError, /retry/u);
  assert.doesNotMatch(recoveredError, /VLM/u);
  assert.doesNotMatch(recoveredError, /Runtime job execution failed/u);
});

test("a quiet running ingestion stream sends SSE keepalive comments", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import(
    "../src/lib/runtime-v2/ingest-compatibility.ts"
  );
  const job = {
    jobId: "job_ingest_keepalive",
    jobType: "document-ingestion",
    workerKind: "document-ingestion-node",
    resourceClass: "document-processing",
    state: "running",
    stage: "processing",
    attempt: 1,
    workerInstanceId: "worker_ingest_keepalive",
    gardenId: "garden-1",
    conversationId: null,
    createdAt: 100,
    startedAt: 101,
    updatedAt: 102,
    finishedAt: null,
    lastHeartbeatAt: 102,
    lastWorkerSequence: 1,
    progressCurrent: 2,
    progressTotal: 4,
    failureCode: null,
    failureMessage: null,
    resourceExhaustion: null,
    cancellationRequested: false,
  };
  let clock = 0;
  const response = createRuntimeIngestSseResponse({
    authority: { userId: 42, gardenId: "garden-1", conversationId: null },
    job,
    model: "selected-model",
    startedAt: 100,
    control: {
      async replay(_authority, _jobId, after) {
        return {
          jobId: job.jobId,
          after,
          nextAfter: after,
          terminal: false,
          hasMore: false,
          events: [],
        };
      },
      async inspect() {
        return job;
      },
      async readOutput() {
        throw new Error("a quiet job has no fenced output yet");
      },
      async wait(milliseconds) {
        clock += milliseconds;
      },
      now() {
        return clock;
      },
      keepAliveIntervalMs: 200,
    },
  });
  const reader = response.body.getReader();
  const first = await reader.read();
  await reader.cancel();
  assert.equal(new TextDecoder().decode(first.value), ": keep-alive\n\n");
});

test("a memory wait streams progress and a missing OCR service has its own error", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import("../src/lib/runtime-v2/ingest-compatibility.ts");
  const job = { jobId: "job_ocr_wait", state: "queued", stage: "waiting-memory" };
  const states = [job, job, { ...job, state: "admitted", stage: null }, {
    ...job, state: "failed", stage: null, failureCode: "SERVICE_DEPENDENCY_UNAVAILABLE",
  }];
  const response = createRuntimeIngestSseResponse({
    authority: { userId: 42, gardenId: "garden-1", conversationId: null },
    job, model: null, startedAt: Date.now(), parseWithVlm: true,
    control: {
      async replay() { return { terminal: true, events: [], nextAfter: 0, hasMore: false }; },
      async inspect() { return states.shift(); },
      async wait() {},
    },
  });
  const frames = await ssePayloads(response);
  assert.equal(frames.pop(), "[DONE]");
  const events = frames.map(frame => JSON.parse(frame));
  assert.deepEqual(events.map(event => event.type), ["progress", "progress", "error"]);
  assert.match(events[0].step, /waiting for memory.*automatically/i);
  assert.match(events[1].step, /starting the document reader/i);
  assert.match(events[2].error, /VLM OCR/);
});

test("viewers of an unassigned upload share status, then replay and observe every checkpoint revision", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import("../src/lib/runtime-v2/ingest-compatibility.ts");
  const job = { jobId: "job_shared", state: "queued", stage: null, attempt: 0, lastWorkerSequence: 0 };
  const identity = { jobId: job.jobId, attempt: 1, workerInstanceId: "worker_shared" };
  const calls = { inspect: 0, wait: [], replay: [], output: [] };
  const control = {
    async inspect() {
      const i = ++calls.inspect;
      if (i < 3) return job;
      if (i === 3) return { ...job, state: "admitted" };
      return { ...job, ...identity, state: i < 6 ? "running" : "cancelled", lastWorkerSequence: 2 };
    },
    async wait(ms) { calls.wait.push(ms); },
    async replay(_authority, _id, after) {
      calls.replay.push([calls.inspect, after]);
      return { terminal: calls.inspect >= 6, nextAfter: 2, hasMore: false, events: after ? [] : [{
        ...identity, sequence: 2, workerSequence: 2, eventType: "worker-checkpoint",
      }] };
    },
    async readOutput(_authority, _id, kind) {
      calls.output.push(kind);
      const revision = calls.output.length;
      return { content: { protocolVersion: 1, identity, stage: "processing", step: "Page " + revision,
        revision, updatedAt: revision, tokenUsage: null, failure: null } };
    },
  };
  const observe = model => createRuntimeIngestSseResponse({
    authority: { userId: 7, gardenId: "test", conversationId: null },
    job, control, model, startedAt: Date.now(),
  });
  const models = ["one", "two", "three", "four"];
  const streams = await Promise.all(models.map(model => ssePayloads(observe(model))));
  assert.equal(calls.inspect, 6);
  assert.deepEqual(calls.wait, Array(5).fill(200));
  assert.deepEqual(calls.replay, [[4, 0], [6, 2]]);
  assert.deepEqual(calls.output, Array(3).fill("checkpoint"));
  for (const [index, frames] of streams.entries()) {
    assert.equal(frames.pop(), "[DONE]");
    const events = frames.map(frame => JSON.parse(frame));
    const error = events.pop();
    assert.equal(error.canceled, true);
    assert.equal(error.tokenUsage.model, models[index]);
    assert.deepEqual(events.map(event => event.step), [
      "Queued for document processing", "Starting the document reader.", "Page 1", "Page 2", "Page 3",
    ]);
  }
});

test("canceling a viewer leaves other viewers live and never shares status across owners or jobs", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import("../src/lib/runtime-v2/ingest-compatibility.ts");
  const signalOwner = new AbortController();
  const inputs = [];
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const control = {
    async inspect(scope, jobId) {
      inputs.push([scope.userId, scope.gardenId, scope.conversationId, jobId]);
      await ready;
      return { state: "cancelled", jobId };
    },
    async replay() { return { terminal: true, nextAfter: 0, hasMore: false, events: [] }; },
  };
  const open = (signal, userId = 7, gardenId = "test", conversationId = null, jobId = "job_group") =>
    ssePayloads(createRuntimeIngestSseResponse({
      authority: { userId, gardenId, conversationId }, signal, control,
      job: { jobId, state: "queued", stage: null, attempt: 0, lastWorkerSequence: 0 },
      model: null, startedAt: Date.now(),
    }));
  const canceled = open(signalOwner.signal);
  const rest = [open(), open(undefined, 8), open(undefined, 7, "other"),
    open(undefined, 7, "test", "chat"), open(undefined, 7, "test", null, "job_other")];
  signalOwner.abort();
  assert.deepEqual(await canceled, []);
  assert.deepEqual(await open(signalOwner.signal), []);
  assert.equal(inputs.length, 5);
  release();
  for (const frames of await Promise.all(rest)) {
    assert.equal(frames.at(-1), "[DONE]");
    assert.equal(JSON.parse(frames[0]).canceled, true);
  }
  await open();
  assert.equal(inputs.length, 6, "a settled status cannot answer a later request");
});

test("a worker checkpoint appearing after assignment is replayed on the first new sequence", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import("../src/lib/runtime-v2/ingest-compatibility.ts");
  const identity = { jobId: "job_sequence", attempt: 1, workerInstanceId: "worker_sequence" };
  const job = { ...identity, state: "running", lastWorkerSequence: 1 };
  let tick = 0;
  const reads = [], history = [];
  const response = createRuntimeIngestSseResponse({
    authority: { userId: 7, gardenId: "test", conversationId: null },
    job, model: null, startedAt: Date.now(),
    control: {
      async inspect() {
        tick++;
        return { ...job, lastWorkerSequence: tick < 3 ? 1 : 2, state: tick < 5 ? "running" : "cancelled" };
      },
      async wait() {},
      async replay(_authority, _id, after) {
        history.push([tick, after]);
        const nextAfter = tick < 3 ? 1 : 2;
        return { terminal: tick === 5, nextAfter, hasMore: false, events: nextAfter === after ? [] : [{
          ...identity, sequence: nextAfter, workerSequence: nextAfter,
          eventType: nextAfter === 1 ? "job-running" : "worker-checkpoint",
        }] };
      },
      async readOutput() {
        reads.push(tick);
        return { content: { protocolVersion: 1, identity, stage: "processing", step: "Page " + tick,
          revision: tick, updatedAt: tick, tokenUsage: null, failure: null } };
      },
    },
  });
  const frames = await ssePayloads(response);
  assert.deepEqual(history, [[0, 0], [3, 1], [5, 2]]);
  assert.deepEqual(reads, [3, 4, 5]);
  assert.deepEqual(frames.slice(0, 3).map(frame => JSON.parse(frame).step), ["Page 3", "Page 4", "Page 5"]);
  assert.equal(JSON.parse(frames.at(-2)).canceled, true);
});

test("a terminal upload reads its final checkpoint even if a live read is still in flight", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import("../src/lib/runtime-v2/ingest-compatibility.ts");
  const identity = { jobId: "job_late", attempt: 1, workerInstanceId: "worker_late" };
  const job = { ...identity, state: "running", lastWorkerSequence: 1 };
  let reads = 0;
  let received, release;
  const firstStarted = new Promise(resolve => { received = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const control = {
    async inspect() { return reads === 0 ? job : { ...job, state: "cancelled" }; },
    async replay(_authority, _id, after) {
      return { terminal: reads > 0, nextAfter: 1, hasMore: false, events: after ? [] : [{
        ...identity, sequence: 1, workerSequence: 1, eventType: "worker-checkpoint",
      }] };
    },
    async readOutput() {
      const revision = ++reads;
      if (revision === 1) {
        received();
        await held;
      }
      return { content: { protocolVersion: 1, identity, stage: "processing", step: "Page " + revision,
        revision, updatedAt: revision, tokenUsage: null, failure: null } };
    },
  };
  const observe = signal => ssePayloads(createRuntimeIngestSseResponse({
    authority: { userId: 7, gardenId: "test", conversationId: null },
    job, control, model: null, startedAt: Date.now(), signal,
  }));
  const abort = new AbortController();
  const live = observe(abort.signal);
  await firstStarted;
  const terminal = observe();
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  release();
  assert.deepEqual(await live, []);
  const frames = await terminal;
  assert.equal(reads, 2);
  assert.equal(JSON.parse(frames[0]).step, "Page 2");
  assert.equal(JSON.parse(frames[1]).canceled, true);
  assert.equal(frames[2], "[DONE]");
});

test("a queue check only confirms the exact idle row, and falls back on a lock or first worker change", async (t) => {
  const { tmpdir } = await import("node:os");
  const { default: Database } = await import("better-sqlite3");
  const home = fs.mkdtempSync(path.join(tmpdir(), "ingest-poll-"));
  const file = path.join(home, "queue.sqlite3");
  const db = new Database(file);
  const old = process.env.BREADBOARD_RUNTIME_V2_DATABASE;
  process.env.BREADBOARD_RUNTIME_V2_DATABASE = file;
  t.after(() => {
    if (old === undefined) delete process.env.BREADBOARD_RUNTIME_V2_DATABASE;
    else process.env.BREADBOARD_RUNTIME_V2_DATABASE = old;
    db.close();
    fs.unlinkSync(file);
    fs.rmdirSync(home);
  });
  db.exec(`
    CREATE TABLE runtime_jobs(
      job_id TEXT PRIMARY KEY, owner_principal, user_id, garden_id, conversation_id, job_type, worker_kind,
      state, stage, created_at, updated_at, attempt, worker_instance_id, last_worker_sequence, cancellation_requested
    );
    INSERT INTO runtime_jobs VALUES
      ('job_1', 'user:7', 7, 'garden', NULL, 'document-ingestion', 'document-ingestion-node',
       'queued', NULL, 11, 12, 0, NULL, 0, 0);
  `);
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { waitForQueueCheck } = await import("../src/lib/runtime-v2/ingest-queue.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const authority = { userId: 7, gardenId: "garden", conversationId: null };
  const job = { jobId: "job_1", state: "queued", stage: null, createdAt: 11, updatedAt: 12 };
  const poll = (scope, row) => waitForQueueCheck({ ...authority, ...scope }, { ...job, ...row });
  const batch = Promise.all([
    poll(), poll({ userId: 8 }), poll({ gardenId: "other" }), poll({ conversationId: "other" }),
    poll({}, { jobId: "job_2" }), poll({}, { updatedAt: 11 }), poll({}, { state: "admitted" }),
    poll({}, { stage: "waiting-memory" }), poll(),
  ]);
  t.mock.timers.tick(200);
  assert.deepEqual(await batch, [true, false, false, false, false, false, false, false, true]);
  for (const change of [
    "BEGIN EXCLUSIVE", "UPDATE runtime_jobs SET attempt=1", "UPDATE runtime_jobs SET worker_instance_id='worker'",
    "UPDATE runtime_jobs SET last_worker_sequence=1", "UPDATE runtime_jobs SET cancellation_requested=1",
    "UPDATE runtime_jobs SET owner_principal='user:2'", "UPDATE runtime_jobs SET stage='waiting-memory'",
    "UPDATE runtime_jobs SET state='cancelled'", "DROP TABLE runtime_jobs",
  ]) {
    const next = poll();
    db.exec(change);
    t.mock.timers.tick(200);
    assert.equal(await next, false, change);
    if (db.inTransaction) db.exec("ROLLBACK");
    else if (!change.startsWith("DROP")) db.exec(
      "UPDATE runtime_jobs SET attempt=0, worker_instance_id=NULL, last_worker_sequence=0, cancellation_requested=0, " +
      "owner_principal='user:7', stage=NULL, state='queued'",
    );
  }
});

test("an arbitrary worker failure checkpoint cannot disclose internal details", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import(
    "../src/lib/runtime-v2/ingest-compatibility.ts"
  );
  const identity = {
    jobId: "job_ingest_private_failure",
    attempt: 1,
    workerInstanceId: "worker_ingest_private_failure",
  };
  const privateDetail =
    "C:\\Users\\private-user\\Documents\\secret.pdf failed at provider.internal:8443";
  const job = {
    jobId: identity.jobId,
    jobType: "document-ingestion",
    workerKind: "document-ingestion-node",
    resourceClass: "document-processing",
    state: "failed",
    stage: "finalizing",
    attempt: identity.attempt,
    workerInstanceId: identity.workerInstanceId,
    gardenId: "garden-1",
    conversationId: null,
    createdAt: 100,
    startedAt: 101,
    updatedAt: 102,
    finishedAt: 102,
    lastHeartbeatAt: 101,
    lastWorkerSequence: 2,
    progressCurrent: 1,
    progressTotal: 4,
    failureCode: "INGEST_WORKER_FAILED",
    failureMessage: "Runtime job execution failed.",
    resourceExhaustion: null,
    cancellationRequested: false,
  };
  const response = createRuntimeIngestSseResponse({
    authority: { userId: 42, gardenId: "garden-1", conversationId: null },
    job,
    model: "selected-model",
    startedAt: Date.now(),
    control: {
      async replay(_authority, _jobId, after) {
        return {
          jobId: identity.jobId,
          after,
          nextAfter: 1,
          terminal: true,
          hasMore: false,
          events: [{
            sequence: 1,
            jobId: identity.jobId,
            attempt: identity.attempt,
            workerInstanceId: identity.workerInstanceId,
            workerSequence: 1,
            eventType: "worker-checkpoint",
            payload: {},
            createdAt: 101,
          }],
        };
      },
      async inspect() {
        return job;
      },
      async readOutput(_authority, _jobId, kind) {
        assert.equal(kind, "checkpoint");
        return {
          jobId: identity.jobId,
          kind,
          content: {
            protocolVersion: 1,
            identity,
            stage: "finalizing",
            step: "Finishing document ingestion…",
            tokenUsage: null,
            failure: { error: privateDetail, visionError: privateDetail },
            revision: 1,
            updatedAt: 102,
          },
        };
      },
    },
  });
  const payloads = await ssePayloads(response);
  assert.equal(payloads.length, 2);
  const event = JSON.parse(payloads[0]);
  assert.equal(event.type, "error");
  assert.equal(event.error, "Upload failed");
  assert.doesNotMatch(JSON.stringify(event), /private-user|secret\.pdf|provider\.internal/u);
  assert.equal(payloads[1], "[DONE]");
});

test("a quota-classified worker failure checkpoint reaches the upload dialog verbatim", async () => {
  // The Feynman Vol. II ingestion: the VLM parse finished, then every model
  // route for concept extraction refused for quota or credits. The worker
  // writes one fixed public sentence for that case; it must pass the closed
  // failure contract while any other wording still falls back to the generic
  // message (previous test).
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import(
    "../src/lib/runtime-v2/ingest-compatibility.ts"
  );
  const identity = {
    jobId: "job_ingest_quota_failure",
    attempt: 1,
    workerInstanceId: "worker_ingest_quota_failure",
  };
  const quotaMessage =
    "Model openrouter/stealth/union-alpha and its fallbacks were rate-limited or out of credits, so the document could not be processed. Add provider credits or wait for the usage limit to reset, or choose another model, then retry the upload.";
  const job = {
    jobId: identity.jobId,
    jobType: "document-ingestion",
    workerKind: "document-ingestion-node",
    resourceClass: "document-processing",
    state: "failed",
    stage: "processing",
    attempt: identity.attempt,
    workerInstanceId: identity.workerInstanceId,
    gardenId: "garden-1",
    conversationId: null,
    createdAt: 100,
    startedAt: 101,
    updatedAt: 102,
    finishedAt: 102,
    lastHeartbeatAt: 101,
    lastWorkerSequence: 2,
    progressCurrent: 2,
    progressTotal: 4,
    failureCode: "INGEST_WORKER_FAILED",
    failureMessage: "Runtime job execution failed.",
    resourceExhaustion: null,
    cancellationRequested: false,
  };
  const response = createRuntimeIngestSseResponse({
    authority: { userId: 42, gardenId: "garden-1", conversationId: null },
    job,
    model: "openrouter/stealth/union-alpha",
    startedAt: Date.now(),
    control: {
      async replay(_authority, _jobId, after) {
        return {
          jobId: identity.jobId,
          after,
          nextAfter: 1,
          terminal: true,
          hasMore: false,
          events: [{
            sequence: 1,
            jobId: identity.jobId,
            attempt: identity.attempt,
            workerInstanceId: identity.workerInstanceId,
            workerSequence: 1,
            eventType: "worker-checkpoint",
            payload: {},
            createdAt: 101,
          }],
        };
      },
      async inspect() {
        return job;
      },
      async readOutput(_authority, _jobId, kind) {
        assert.equal(kind, "checkpoint");
        return {
          jobId: identity.jobId,
          kind,
          content: {
            protocolVersion: 1,
            identity,
            stage: "processing",
            step: "Retrying concept extraction for section 1 of 42 after a temporary upstream error (3/3)…",
            tokenUsage: null,
            failure: {
              error: quotaMessage,
              visionError: null,
              recoveryId: "rec_0123456789abcdef0123456789abcdef",
            },
            revision: 589,
            updatedAt: 102,
          },
        };
      },
    },
  });
  const payloads = await ssePayloads(response);
  // A valid checkpoint also replays its last progress step before the error.
  const events = payloads.slice(0, -1).map((payload) => JSON.parse(payload));
  const progress = events.find((candidate) => candidate.type === "progress");
  assert.match(progress?.step ?? "", /section 1 of 42/u);
  const event = events.at(-1);
  assert.equal(event.type, "error");
  assert.equal(event.error, quotaMessage);
  // The retained-upload handle rides along so the failed row can offer Resume.
  assert.equal(event.recoveryId, "rec_0123456789abcdef0123456789abcdef");
  assert.equal(payloads.at(-1), "[DONE]");
});

test("ZIP ingestion reports unreadable and partial archives without exposing private parser output", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import("../src/lib/runtime-v2/ingest-compatibility.ts");
  const { emptyIngestTokenUsage } = await import("../src/lib/ingest-token-usage.ts");
  const { publicIngestFailureMessage, serializeRuntimeV2DocumentIngestionResult } = await import(
    "../scripts/runtime-v2-document-ingestion-worker.mjs"
  );
  const identity = { jobId: "job_zip", workerInstanceId: "worker_zip", attempt: 1 };
  const model = "selected-model";
  async function terminalEvent(state, content) {
    const job = { ...identity, state, failureMessage: "Runtime job execution failed." };
    const eventType = state === "failed" ? "worker-checkpoint" : "worker-complete";
    const response = createRuntimeIngestSseResponse({
      authority: { userId: 42, gardenId: "garden-1", conversationId: null },
      job, model, startedAt: Date.now(),
      control: {
        async replay(_authority, _jobId, after) {
          return {
            nextAfter: 1, terminal: true, hasMore: false,
            events: after ? [] : [{ ...identity, eventType, sequence: 1, workerSequence: 1 }],
          };
        },
        async inspect() { return job; },
        async readOutput() { return { content }; },
      },
    });
    const payloads = await ssePayloads(response);
    assert.equal(payloads.at(-1), "[DONE]");
    return JSON.parse(payloads.at(-2));
  }

  const error = new Error("private-path/secret-scan.pdf");
  error.name = "UnreadableArchiveError";
  const message = publicIngestFailureMessage({ error });
  assert.match(message, /ZIP.*PDFs.*slides.*text.*OCR/u);
  assert.doesNotMatch(message, /private-path|secret-scan/u);
  assert.equal(publicIngestFailureMessage({ error: new AggregateError([error]) }), message);
  const failure = await terminalEvent("failed", {
    protocolVersion: 1, identity, stage: "processing", step: "Reading ZIP.",
    tokenUsage: null, failure: { error: message, visionError: null }, revision: 1, updatedAt: 102,
  });
  assert.equal(failure.error, message);

  const result = JSON.parse(serializeRuntimeV2DocumentIngestionResult({
    identity, completionSequence: 1,
    value: {
      success: true, filename: "Lecture.ZIP", slug: "lecture", sourceRelPath: "sources/lecture.md",
      wordCount: 12, topicCount: 0, imageCount: 0, mapGenerated: false, durationMs: 1,
      tokenUsage: { ...emptyIngestTokenUsage(), model }, screenshotWarning: error.message,
    },
  }));
  const partial = await terminalEvent("succeeded", result);
  assert.equal(partial.type, "result");
  assert.match(partial.screenshotWarning, /ZIP.*skipped.*source note/u);
  assert.doesNotMatch(partial.screenshotWarning, /private-path|secret-scan/u);
  result.result.screenshotWarning += error.message;
  assert.equal((await terminalEvent("succeeded", result)).type, "error");
});

test("terminal inspect drains the completion event committed after the first replay", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { createRuntimeIngestSseResponse } = await import(
    "../src/lib/runtime-v2/ingest-compatibility.ts"
  );
  const identity = {
    jobId: "job_ingest_race",
    attempt: 1,
    workerInstanceId: "worker_ingest_race",
  };
  const baseJob = {
    jobId: identity.jobId,
    jobType: "document-ingestion",
    workerKind: "document-ingestion-node",
    resourceClass: "document-processing",
    state: "running",
    stage: "processing",
    attempt: identity.attempt,
    workerInstanceId: identity.workerInstanceId,
    gardenId: "garden-1",
    conversationId: null,
    createdAt: 100,
    startedAt: 101,
    updatedAt: 102,
    finishedAt: null,
    lastHeartbeatAt: 102,
    lastWorkerSequence: 1,
    progressCurrent: 1,
    progressTotal: 4,
    failureCode: null,
    failureMessage: null,
    resourceExhaustion: null,
    cancellationRequested: false,
  };
  const terminalJob = {
    ...baseJob,
    state: "succeeded",
    stage: "finalizing",
    updatedAt: 104,
    finishedAt: 104,
    lastWorkerSequence: 2,
    progressCurrent: 4,
  };
  const tokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    estimated: false,
    startedCalls: 0,
    completedCalls: 0,
    reportedCalls: 0,
    unreportedCalls: 0,
    inFlightCalls: 0,
    model: "selected-model",
  };
  let replayCalls = 0;
  const waits = [];
  const outputKinds = [];
  const visualDescriptions = { total: 3, described: 1, existing: 0, pending: 2, unavailable: 0,
    serviceUnavailable: true, warnings: ["Visual description service unavailable; remaining images retain searchable source context and can be retried."] };
  const response = createRuntimeIngestSseResponse({
    authority: { userId: 42, gardenId: "garden-1", conversationId: null },
    job: baseJob,
    model: "selected-model",
    startedAt: Date.now(),
    control: {
      async replay(_authority, _jobId, after) {
        replayCalls += 1;
        if (replayCalls === 1) {
          return {
            jobId: identity.jobId,
            after,
            nextAfter: after,
            terminal: false,
            hasMore: false,
            events: [],
          };
        }
        if (replayCalls === 2) {
          return {
            jobId: identity.jobId,
            after,
            nextAfter: 1,
            terminal: false,
            hasMore: false,
            events: [{
              sequence: 1,
              jobId: identity.jobId,
              attempt: identity.attempt,
              workerInstanceId: identity.workerInstanceId,
              workerSequence: 2,
              eventType: "worker-complete",
              payload: {},
              createdAt: 103,
            }],
          };
        }
        return {
          jobId: identity.jobId,
          after,
          nextAfter: 1,
          terminal: true,
          hasMore: false,
          events: [],
        };
      },
      async inspect() {
        return terminalJob;
      },
      async readOutput(_authority, _jobId, kind) {
        outputKinds.push(kind);
        if (kind === "checkpoint") {
          return {
            jobId: identity.jobId,
            kind,
            content: {
              protocolVersion: 1,
              identity,
              stage: "finalizing",
              step: "Finishing up…",
              tokenUsage,
              failure: null,
              revision: 2,
              updatedAt: 103,
            },
          };
        }
        return {
          jobId: identity.jobId,
          kind,
          content: {
            protocolVersion: 1,
            identity,
            completionSequence: 2,
            result: {
              success: true,
              filename: "source.md",
              slug: "source",
              sourceRelPath: "garden-1/sources/source.md",
              wordCount: 2,
              topicCount: 0,
              imageCount: 0,
              visualDescriptions,
              mapGenerated: false,
              durationMs: 3,
              tokenUsage,
            },
          },
        };
      },
      async wait(milliseconds) {
        waits.push(milliseconds);
      },
    },
  });
  const payloads = await ssePayloads(response);
  assert.equal(replayCalls, 3);
  assert.deepEqual(waits, [200]);
  assert.deepEqual(
    outputKinds,
    ["result"],
    "assignment must not authorize a checkpoint read before worker-checkpoint",
  );
  assert.equal(JSON.parse(payloads.at(-2)).type, "result");
  assert.deepEqual(JSON.parse(payloads.at(-2)).visualDescriptions, visualDescriptions);
  assert.equal(payloads.at(-1), "[DONE]");
});

test("an already-succeeded cancel disposition does not authorize a client abort", async () => {
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = path.join(dashboardRoot, "src");
  await import("../scripts/learn-worker-import-hook.mjs");
  const { runtimeIngestCancellationDisposition } = await import(
    "../src/lib/runtime-v2/ingest-cancellation.ts"
  );
  const succeeded = {
    jobId: "job_ingest_already_done",
    state: "succeeded",
    cancellationRequested: false,
  };
  assert.deepEqual(runtimeIngestCancellationDisposition(succeeded), {
    jobId: succeeded.jobId,
    state: "succeeded",
    accepted: false,
  });
  assert.equal(
    runtimeIngestCancellationDisposition({
      ...succeeded,
      state: "cancelling",
      cancellationRequested: true,
    }).accepted,
    true,
  );
});

test("existing upload clients provide trusted stream metadata and explicit cancellation", () => {
  for (const relativePath of [
    path.join("src", "app", "gardens", "[clusterSlug]", "workspace-client.tsx"),
    path.join("src", "app", "dashboard", "dashboard-client.tsx"),
  ]) {
    const source = fs.readFileSync(path.join(dashboardRoot, relativePath), "utf8");
    assert.match(source, /X-Breadboard-Ingest-Cluster-Slug/u);
    assert.match(source, /X-Breadboard-Ingest-File-Size/u);
    assert.match(source, /X-Breadboard-Ingest-Request-Id/u);
    assert.match(source, /beginRuntimeIngestRecovery/u);
    assert.match(source, /bindRuntimeIngestResponse/u);
    const recoverySource = source.includes("useGardenRestoredUploads")
      ? fs.readFileSync(path.join(dashboardRoot, "src/app/components/use-garden-restored-uploads.ts"), "utf8")
      : source;
    assert.match(recoverySource, /cancelPendingRuntimeIngest/u);
    assert.match(source, /recoverRuntimeIngest/u);
    assert.match(recoverySource, /runtimeIngestRecoveries/u);
    const requestIdentity = source.indexOf("const requestId = crypto.randomUUID()");
    const persisted = source.indexOf("beginRuntimeIngestRecovery({", requestIdentity);
    const submitted = source.indexOf('fetch("/api/ingest"', persisted);
    assert.ok(requestIdentity >= 0 && requestIdentity < persisted);
    assert.ok(persisted < submitted, "recovery identity must persist before POST");
    assert.doesNotMatch(
      source,
      /The upload finished before cancellation could be accepted/u,
    );
    assert.doesNotMatch(
      source,
      /formData\.append\("file", file\);\s*formData\.append\("clusterSlug"/u,
    );
  }

  const workspaceSource = fs.readFileSync(
    path.join(
      dashboardRoot,
      "src",
      "app",
      "gardens",
      "[clusterSlug]",
      "workspace-client.tsx",
    ),
    "utf8",
  );
  assert.match(
    workspaceSource,
    /if \(runtimeIngestRecoveryRecord\(requestId\)\) \{\s*continueSyllabusRecovery\(\);\s*return;\s*\}/u,
  );
});

test("reattach, lookup, and pending-cancel routes close authority and job-kind validation", () => {
  const eventsRoute = fs.readFileSync(
    path.join(
      dashboardRoot,
      "src",
      "app",
      "api",
      "ingest",
      "jobs",
      "[jobId]",
      "events",
      "route.ts",
    ),
    "utf8",
  );
  assert.match(eventsRoute, /requireOwnedClusterFromSlug/u);
  assert.match(eventsRoute, /inspectRuntimeJob/u);
  assert.match(eventsRoute, /isRuntimeDocumentIngestionJob/u);
  assert.match(eventsRoute, /createRuntimeIngestSseResponse/u);
  assert.doesNotMatch(
    eventsRoute,
    /runIngest|withCapabilityLease|child_process|\bspawn\s*\(/u,
  );

  const lookupRoute = fs.readFileSync(
    path.join(
      dashboardRoot,
      "src",
      "app",
      "api",
      "ingest",
      "jobs",
      "lookup",
      "route.ts",
    ),
    "utf8",
  );
  assert.match(lookupRoute, /requireOwnedClusterFromSlug/u);
  assert.match(lookupRoute, /runtimeIngestIdempotencyKey/u);
  assert.match(lookupRoute, /lookupRuntimeJobByIdempotencyKey/u);
  assert.match(lookupRoute, /isRuntimeDocumentIngestionJob/u);
  assert.doesNotMatch(lookupRoute, /request\.json/u);

  const pendingCancelRoute = fs.readFileSync(
    path.join(
      dashboardRoot,
      "src",
      "app",
      "api",
      "ingest",
      "jobs",
      "cancel-pending",
      "route.ts",
    ),
    "utf8",
  );
  assert.match(pendingCancelRoute, /requireOwnedClusterFromSlug/u);
  assert.match(pendingCancelRoute, /runtimeIngestIdempotencyKey/u);
  assert.match(pendingCancelRoute, /lookupRuntimeJobByIdempotencyKey/u);
  assert.match(pendingCancelRoute, /isRuntimeDocumentIngestionJob/u);
  assert.match(pendingCancelRoute, /cancelRuntimeJobByIdempotencyKey/u);
  assert.match(pendingCancelRoute, /JOB_NOT_FOUND/u);
  assert.doesNotMatch(pendingCancelRoute, /request\.json/u);
});

test("ingestion recovery persists only bounded nonsecret identity until terminal", async () => {
  const values = new Map();
  const previousStorage = globalThis.sessionStorage;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
  });
  try {
    const recovery = await import(
      "../src/lib/runtime-v2/ingest-recovery-client.ts"
    );
    const record = recovery.beginRuntimeIngestRecovery({
      requestId: "request_1",
      clusterSlug: "garden-1",
      filename: "source.md",
      fileKey: "source.md-12",
      startedAt: 100,
    });
    assert.equal(record.jobId, null);
    assert.equal(record.purpose, "documents");
    assert.doesNotMatch(JSON.stringify(record), /token|authorization|cookie/iu);

    const response = new Response(null, {
      headers: {
        "X-Breadboard-Runtime-Job-Id": "job_1",
        "X-Breadboard-Ingest-Model": encodeURIComponent("model-1"),
        "X-Breadboard-Ingest-Started-At": "101",
      },
    });
    const bound = recovery.bindRuntimeIngestResponse("request_1", response);
    assert.equal(bound.jobId, "job_1");
    assert.equal(bound.model, "model-1");
    assert.equal(recovery.runtimeIngestRecoveries().length, 1);

    recovery.forgetRuntimeIngestRecovery("request_1");
    assert.deepEqual(recovery.runtimeIngestRecoveries(), []);
  } finally {
    if (previousStorage === undefined) delete globalThis.sessionStorage;
    else {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: previousStorage,
      });
    }
  }
});

test("cancel between durable submit and response headers resolves by idempotency", async () => {
  const values = new Map();
  const previousStorage = globalThis.sessionStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
  });
  try {
    const recovery = await import(
      "../src/lib/runtime-v2/ingest-recovery-client.ts"
    );
    recovery.beginRuntimeIngestRecovery({
      requestId: "request_race",
      clusterSlug: "garden-1",
      filename: "race.md",
      fileKey: "race.md-10",
      startedAt: 100,
    });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({
        jobId: "job_race",
        state: "cancelling",
        accepted: true,
      });
    };
    assert.equal(
      await recovery.cancelPendingRuntimeIngest("request_race"),
      true,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/ingest/jobs/cancel-pending");
    assert.equal(
      calls[0].init.headers["X-Breadboard-Ingest-Request-Id"],
      "request_race",
    );
    assert.deepEqual(
      {
        jobId: recovery.runtimeIngestRecoveryRecord("request_race").jobId,
        cancelRequested:
          recovery.runtimeIngestRecoveryRecord("request_race").cancelRequested,
      },
      { jobId: "job_race", cancelRequested: true },
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage === undefined) delete globalThis.sessionStorage;
    else {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: previousStorage,
      });
    }
  }
});

test("cancel before submission installs a durable tombstone and retires the browser record", async () => {
  const values = new Map();
  const previousStorage = globalThis.sessionStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
  });
  try {
    const recovery = await import(
      "../src/lib/runtime-v2/ingest-recovery-client.ts"
    );
    recovery.beginRuntimeIngestRecovery({
      requestId: "request_before_submit",
      clusterSlug: "garden-1",
      filename: "pending.md",
      fileKey: "pending.md-10",
      startedAt: 100,
    });
    globalThis.fetch = async () => Response.json({
      jobId: null,
      state: "pending",
      accepted: true,
    });
    assert.equal(
      await recovery.cancelPendingRuntimeIngest("request_before_submit"),
      true,
    );
    assert.equal(
      recovery.runtimeIngestRecoveryRecord("request_before_submit"),
      null,
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage === undefined) delete globalThis.sessionStorage;
    else {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: previousStorage,
      });
    }
  }
});

test("closed pending-cancel quota retains cancellation recovery metadata", async () => {
  const values = new Map();
  const previousStorage = globalThis.sessionStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
  });
  try {
    const recovery = await import(
      "../src/lib/runtime-v2/ingest-recovery-client.ts"
    );
    recovery.beginRuntimeIngestRecovery({
      requestId: "request_quota",
      clusterSlug: "garden-1",
      filename: "quota.md",
      fileKey: "quota.md-10",
      startedAt: 100,
    });
    globalThis.fetch = async () => Response.json(
      { code: "JOB_CANCELLATION_QUOTA_EXCEEDED" },
      { status: 429 },
    );
    await assert.rejects(
      recovery.cancelPendingRuntimeIngest("request_quota"),
      /cancellation is unavailable/u,
    );
    assert.deepEqual(
      recovery.runtimeIngestRecoveryRecord("request_quota"),
      {
        protocolVersion: 1,
        requestId: "request_quota",
        jobId: null,
        clusterSlug: "garden-1",
        filename: "quota.md",
        fileKey: "quota.md-10",
        purpose: "documents",
        startedAt: 100,
        model: null,
        cancelRequested: true,
      },
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage === undefined) delete globalThis.sessionStorage;
    else {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: previousStorage,
      });
    }
  }
});

test("reload reattaches the durable SSE replay and clears only after terminal", async () => {
  const values = new Map();
  const previousStorage = globalThis.sessionStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
  });
  try {
    const recovery = await import(
      "../src/lib/runtime-v2/ingest-recovery-client.ts"
    );
    recovery.beginRuntimeIngestRecovery({
      requestId: "request_reload",
      clusterSlug: "garden-1",
      filename: "reload.md",
      fileKey: "reload.md-10",
      startedAt: 100,
    });
    const record = recovery.bindRuntimeIngestRecovery("request_reload", {
      jobId: "job_reload",
      model: "model-1",
    });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(
        'data: {"type":"progress","step":"Saving…"}\n\n' +
          'data: {"type":"result","success":true,"slug":"reload"}\n\n' +
          "data: [DONE]\n\n",
        {
          headers: {
            "Content-Type": "text/event-stream",
            "X-Breadboard-Runtime-Job-Id": "job_reload",
            "X-Breadboard-Runtime-Job-State": "running",
          },
        },
      );
    };
    const events = [];
    const outcome = await recovery.recoverRuntimeIngest(
      record,
      (event) => events.push(event),
      { lookupWaitMs: 100, retryIntervalMs: 0 },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/ingest/jobs/job_reload/events");
    assert.equal(events.length, 2);
    assert.equal(outcome.terminalEvent.type, "result");
    assert.equal(recovery.runtimeIngestRecoveryRecord("request_reload"), null);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage === undefined) delete globalThis.sessionStorage;
    else {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: previousStorage,
      });
    }
  }
});

test("a terminal cancel disposition resolves and retires recovery metadata", async () => {
  const values = new Map();
  const previousStorage = globalThis.sessionStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
  });
  try {
    const recovery = await import(
      "../src/lib/runtime-v2/ingest-recovery-client.ts"
    );
    recovery.beginRuntimeIngestRecovery({
      requestId: "request_finished",
      clusterSlug: "garden-1",
      filename: "finished.md",
      fileKey: "finished.md-10",
      startedAt: 100,
    });
    const record = recovery.bindRuntimeIngestRecovery("request_finished", {
      jobId: "job_finished",
    });
    globalThis.fetch = async () => Response.json({
      jobId: "job_finished",
      state: "succeeded",
      accepted: false,
    });
    assert.equal(await recovery.cancelRuntimeIngestRecovery(record), true);
    assert.equal(recovery.runtimeIngestRecoveryRecord("request_finished"), null);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage === undefined) delete globalThis.sessionStorage;
    else {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: previousStorage,
      });
    }
  }
});

test("recovery SSE parsing is buffer-bounded and cancels a rejected reader", async () => {
  const recovery = await import(
    "../src/lib/runtime-v2/ingest-recovery-client.ts"
  );
  let canceled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1).fill(0x61));
    },
    cancel() {
      canceled = true;
    },
  });
  await assert.rejects(
    recovery.readRuntimeIngestEventStream(
      new Response(body, {
        headers: { "X-Breadboard-Runtime-Job-State": "running" },
      }),
      () => undefined,
    ),
    /bounded buffer/,
  );
  assert.equal(canceled, true);
});

test("recovery SSE parsing accepts a book-sized result event", async () => {
  // A 256 KB result (a textbook's topics) used to overflow a 64 KB cap, so a
  // reattached upload looped on "Finishing document ingestion…" forever.
  const recovery = await import(
    "../src/lib/runtime-v2/ingest-recovery-client.ts"
  );
  const topics = "x".repeat(300 * 1024);
  const frame = `data: ${JSON.stringify({ type: "result", success: true, topics })}

data: [DONE]

`;
  const outcome = await recovery.readRuntimeIngestEventStream(
    new Response(frame, {
      headers: { "X-Breadboard-Runtime-Job-State": "succeeded" },
    }),
    () => undefined,
  );
  assert.equal(outcome.terminalEvent?.type, "result");
});
