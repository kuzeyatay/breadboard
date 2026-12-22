import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  PERMISSION_WAIT_TIMEOUT_MS,
  PRE_DISPATCH_STREAM_TIMEOUT_MS,
  RUNTIME_INACTIVITY_TIMEOUT_MS,
  SILENT_STREAM_TIMEOUT_MS,
  UNSUBMITTED_RUN_TIMEOUT_MS,
  runtimeIdentityKey,
  streamSupervisorDecision,
  streamSupervisorTiming,
} from "../src/lib/hermes/stream-supervisor.ts";

const eventStream = fs.readFileSync(
  new URL("../src/lib/hermes/event-stream.ts", import.meta.url),
  "utf8",
);

const base = {
  boundIdentity: "hermes:sess_old:live_old",
  currentIdentity: "hermes:sess_old:live_old",
  sawRuntimeEvent: false,
  submitted: true,
  elapsedMs: 0,
  finalized: false,
  timedOut: false,
};

test("an old turn gets a full recovery window after its pump restarts", () => {
  const subscriptionOpenedAt = Date.parse("2026-10-09T19:39:05Z");
  const timing = {
    subscriptionOpenedAt,
    submittedAt: "2026-10-09T19:27:06.967Z",
    lastRuntimeEventAt: subscriptionOpenedAt,
  };
  for (const elapsed of [1_000, 15_000, SILENT_STREAM_TIMEOUT_MS - 1]) {
    assert.equal(streamSupervisorDecision({
      ...base,
      ...streamSupervisorTiming({ ...timing, now: subscriptionOpenedAt + elapsed }),
    }), null, "a recovered turn must be allowed to query its saved result");
  }
  assert.deepEqual(streamSupervisorDecision({
    ...base,
    ...streamSupervisorTiming({ ...timing, now: subscriptionOpenedAt + SILENT_STREAM_TIMEOUT_MS }),
  }), { kind: "silent_timeout" }, "unavailable recovery is still bounded");
});

test("a slow prompt dispatch receives its recovery window after submission", () => {
  const subscriptionOpenedAt = 1_000_000;
  const submittedAt = subscriptionOpenedAt + 180_000;
  const timing = streamSupervisorTiming({
    now: submittedAt + 1_000,
    subscriptionOpenedAt,
    submittedAt: new Date(submittedAt).toISOString(),
    lastRuntimeEventAt: subscriptionOpenedAt,
  });
  assert.deepEqual(timing, { elapsedMs: 1_000, msSinceLastEvent: 1_000 });
  assert.equal(streamSupervisorDecision({ ...base, ...timing }), null);
});

test("a replacement subscription does not inherit the abandoned connection's silence", () => {
  const subscriptionOpenedAt = 2_000_000;
  const timing = streamSupervisorTiming({
    now: subscriptionOpenedAt + 1_000,
    subscriptionOpenedAt,
    submittedAt: new Date(subscriptionOpenedAt - 600_000).toISOString(),
    lastRuntimeEventAt: subscriptionOpenedAt - 300_000,
  });
  assert.deepEqual(timing, { elapsedMs: 1_000, msSinceLastEvent: 1_000 });
  assert.equal(streamSupervisorDecision({ ...base, ...timing, sawRuntimeEvent: true }), null);
});

test("missing dispatch timestamps cannot make a recovery window unbounded", () => {
  for (const submittedAt of [undefined, "invalid"]) {
    const timing = streamSupervisorTiming({
      now: 1_000_000 + SILENT_STREAM_TIMEOUT_MS,
      subscriptionOpenedAt: 1_000_000,
      submittedAt,
      lastRuntimeEventAt: 1_000_000,
    });
    assert.deepEqual(streamSupervisorDecision({ ...base, ...timing }), { kind: "silent_timeout" });
  }
});

test("a replaced runtime identity is adopted rather than waited out", () => {
  // The regression: Hermes restarts, the first dispatch fails, the turn is
  // re-dispatched onto a new session, and the row's identity is rewritten
  // after this stream already subscribed to the old one.
  assert.deepEqual(
    streamSupervisorDecision({
      ...base,
      currentIdentity: "hermes:sess_new:live_new",
    }),
    { kind: "rebind" },
  );
});

test("a live session reissued under the same durable id still rebinds", () => {
  assert.deepEqual(
    streamSupervisorDecision({
      ...base,
      currentIdentity: "hermes:sess_old:live_new",
    }),
    { kind: "rebind" },
  );
});

test("an unchanged identity is left alone", () => {
  assert.equal(streamSupervisorDecision({ ...base }), null);
});


test("an unreadable row never triggers a rebind to nothing", () => {
  assert.equal(
    streamSupervisorDecision({ ...base, currentIdentity: null }),
    null,
  );
});

test("rebinding wins over the silence timeout", () => {
  // A replaced identity explains the silence and is recoverable, so the turn
  // must not be failed when both conditions hold at once.
  assert.deepEqual(
    streamSupervisorDecision({
      ...base,
      currentIdentity: "hermes:sess_new:live_new",
      elapsedMs: SILENT_STREAM_TIMEOUT_MS * 2,
    }),
    { kind: "rebind" },
  );
});

test("a submitted run that never emits is failed instead of hanging", () => {
  assert.equal(
    streamSupervisorDecision({ ...base, elapsedMs: SILENT_STREAM_TIMEOUT_MS - 1 }),
    null,
  );
  assert.deepEqual(
    streamSupervisorDecision({ ...base, elapsedMs: SILENT_STREAM_TIMEOUT_MS }),
    { kind: "silent_timeout" },
  );
});

test("the silence timeout leaves live, finished and undispatched turns alone", () => {
  const expired = { ...base, elapsedMs: SILENT_STREAM_TIMEOUT_MS * 2 };
  // Streaming normally — silence is measured from the first event, not dispatch.
  assert.equal(
    streamSupervisorDecision({ ...expired, sawRuntimeEvent: true }),
    null,
  );
  // Not yet handed to the runtime: the pre-dispatch deadline owns this case.
  assert.equal(streamSupervisorDecision({ ...expired, submitted: false }), null);
  // Already persisted, and already reported.
  assert.equal(streamSupervisorDecision({ ...expired, finalized: true }), null);
  assert.equal(streamSupervisorDecision({ ...expired, timedOut: true }), null);
});

test("a turn that streams and then goes quiet is stopped, not left hanging", () => {
  // The regression: a turn produced output, the runtime stopped answering about
  // it, and the pump waited forever — leaving the run active and every later
  // message in that conversation rejected.
  const streaming = { ...base, sawRuntimeEvent: true };
  assert.equal(
    streamSupervisorDecision({
      ...streaming,
      msSinceLastEvent: RUNTIME_INACTIVITY_TIMEOUT_MS - 1,
    }),
    null,
  );
  assert.deepEqual(
    streamSupervisorDecision({
      ...streaming,
      msSinceLastEvent: RUNTIME_INACTIVITY_TIMEOUT_MS,
    }),
    { kind: "inactivity_timeout" },
  );
});

test("a turn parked on an approval is given the person's own time to answer", () => {
  // Hermes says nothing at all while an approval waits, so the inactivity bound
  // must not read a person thinking as a dead runtime.
  const awaiting = {
    ...base,
    sawRuntimeEvent: true,
    awaitingPermission: true,
  };
  assert.equal(
    streamSupervisorDecision({
      ...awaiting,
      msSinceLastEvent: RUNTIME_INACTIVITY_TIMEOUT_MS * 2,
    }),
    null,
  );
  // But not forever: an approval Hermes never expires still ends the turn.
  assert.deepEqual(
    streamSupervisorDecision({
      ...awaiting,
      msSinceLastEvent: PERMISSION_WAIT_TIMEOUT_MS,
    }),
    { kind: "inactivity_timeout" },
  );
  assert.ok(PERMISSION_WAIT_TIMEOUT_MS > RUNTIME_INACTIVITY_TIMEOUT_MS);
});

test("inactivity never overrides a rebind, a finished turn or an undispatched one", () => {
  const stalled = {
    ...base,
    sawRuntimeEvent: true,
    msSinceLastEvent: RUNTIME_INACTIVITY_TIMEOUT_MS * 2,
  };
  assert.deepEqual(
    streamSupervisorDecision({
      ...stalled,
      currentIdentity: "hermes:sess_new:live_new",
    }),
    { kind: "rebind" },
  );
  assert.equal(streamSupervisorDecision({ ...stalled, finalized: true }), null);
  assert.equal(streamSupervisorDecision({ ...stalled, timedOut: true }), null);
  assert.equal(streamSupervisorDecision({ ...stalled, submitted: false }), null);
});

test("the pump heartbeats its run so a dead pump releases the conversation", () => {
  // Liveness cannot live in process memory: whoever asks whether this run still
  // has an owner is usually a different process.
  assert.match(eventStream, /queueRuntimeRunHeartbeat\(streamRun\.id\)/);
  assert.match(eventStream, /RUN_HEARTBEAT_INTERVAL_MS/);
  // A finalized turn must stop claiming its run.
  assert.match(eventStream, /!persisted &&\s*streamRun &&/);
});

test("the browser watchdog reports first so the server bound is looser", async () => {
  const { AGENT_STREAM_FIRST_ACTIVITY_TIMEOUT_MS } = await import(
    "../src/app/components/hermes/agent-stream-watchdog.ts"
  );
  assert.ok(SILENT_STREAM_TIMEOUT_MS > AGENT_STREAM_FIRST_ACTIVITY_TIMEOUT_MS);
});

test("resource admission failures cross the SSE boundary as terminal structured errors", () => {
  assert.match(eventStream, /runtimeStartupResourceFailure\(error\)/);
  // A resource failure keeps its own code; a dropped agent connection is named
  // as one, so recovery can tell it from a real stream error.
  assert.match(eventStream, /code: resourceFailure\?\.code \?\? \(reattachingSince !== undefined \|\| isConnectionAbort\(error\)\s*\? "runtime_connection_lost" : "stream_error"\)/);
  assert.match(eventStream, /recoverable: !resourceFailure/);
});

test("cold route compilation cannot expire the stream before prompt dispatch", async () => {
  const { AGENT_STREAM_FIRST_ACTIVITY_TIMEOUT_MS } = await import(
    "../src/app/components/hermes/agent-stream-watchdog.ts"
  );
  assert.ok(PRE_DISPATCH_STREAM_TIMEOUT_MS >= AGENT_STREAM_FIRST_ACTIVITY_TIMEOUT_MS);
  assert.match(eventStream, /const markPumpConnected = \(\) =>/);
  assert.match(eventStream, /sink\.markConnected\(\);[\s\S]*PRE_DISPATCH_STREAM_TIMEOUT_MS/);
  assert.doesNotMatch(eventStream, /}, 15_000\);/);
});

test("identity keys separate durable id, live id and runtime kind", () => {
  assert.notEqual(
    runtimeIdentityKey({ runtimeKind: "hermes", externalSessionId: "a", liveSessionId: "1" }),
    runtimeIdentityKey({ runtimeKind: "hermes", externalSessionId: "a", liveSessionId: "2" }),
  );
  assert.equal(
    runtimeIdentityKey({ runtimeKind: "hermes", externalSessionId: "a", liveSessionId: undefined }),
    runtimeIdentityKey({ runtimeKind: "hermes", externalSessionId: "a" }),
  );
});

test("the pump re-reads identity from SQLite and resubscribes in place", () => {
  // Identity must come from the durable row on every poll: the prompt POST and
  // this stream can run in separate Next.js module contexts, so an in-process
  // notification would not reach the pump.
  assert.match(eventStream, /currentRuntimeIdentity\(session\.row\.id\)/);
  assert.match(eventStream, /streamSupervisorDecision\(\{/);

  // The rebind must swap the subscription without tearing down the viewer, or
  // the browser loses the turn it is waiting on.
  const generator = eventStream.slice(
    eventStream.indexOf("async function* subscribeAcrossRebinds"),
    eventStream.indexOf("for await (const event of subscribeAcrossRebinds())"),
  );
  assert.match(generator, /yield\* runtime\.streamSession\(/);
  assert.match(generator, /session = pendingRebind/);
  assert.match(generator, /runtimeSubscription = new AbortController\(\)/);
  assert.doesNotMatch(generator, /sink\.close\(\)/);

  // The supervisor must not outlive the turn.
  assert.match(eventStream, /clearInterval\(supervisor\)/);
});

test("a run whose prompt hand-off never returns is stopped instead of thinking forever", () => {
  const base = {
    boundIdentity: "a",
    currentIdentity: "a",
    sawRuntimeEvent: false,
    submitted: false,
    elapsedMs: 0,
    finalized: false,
    timedOut: false,
  };
  assert.equal(streamSupervisorDecision({ ...base, runAgeMs: UNSUBMITTED_RUN_TIMEOUT_MS - 1 }), null);
  assert.deepEqual(
    streamSupervisorDecision({ ...base, runAgeMs: UNSUBMITTED_RUN_TIMEOUT_MS }),
    { kind: "dispatch_timeout" },
  );
  // A run that has no age yet (no durable row) keeps the old behaviour.
  assert.equal(streamSupervisorDecision({ ...base }), null);
});

// 2026-12-16: after a restart the adopting pump waited the full first-output
// window for a turn the restarted runtime no longer had. A turn the runtime
// still runs re-reports "busy" every ten seconds, so a taken-over pump stops sooner.
test("a pump that adopted an orphaned run gives up on a lost turn sooner", async () => {
  const { TAKEN_OVER_SILENT_TIMEOUT_MS } = await import("../src/lib/hermes/stream-supervisor.ts");
  assert.ok(TAKEN_OVER_SILENT_TIMEOUT_MS < SILENT_STREAM_TIMEOUT_MS);
  assert.ok(TAKEN_OVER_SILENT_TIMEOUT_MS >= 30_000, "three missed busy reports at least");
  assert.equal(streamSupervisorDecision({ ...base, takenOver: true, elapsedMs: TAKEN_OVER_SILENT_TIMEOUT_MS - 1 }), null);
  assert.deepEqual(streamSupervisorDecision({ ...base, takenOver: true, elapsedMs: TAKEN_OVER_SILENT_TIMEOUT_MS }), { kind: "silent_timeout" });
  // A fresh dispatch keeps the full window.
  assert.equal(streamSupervisorDecision({ ...base, elapsedMs: TAKEN_OVER_SILENT_TIMEOUT_MS }), null);
  // Once the runtime speaks, the ordinary inactivity bound applies.
  assert.equal(streamSupervisorDecision({ ...base, takenOver: true, sawRuntimeEvent: true, elapsedMs: 600_000, msSinceLastEvent: 5_000 }), null);
  // The pump reads the mark the recovery sweep writes.
  assert.match(eventStream, /takenOver: active\.takenOver === true/);
  const recovery = fs.readFileSync(new URL("../src/lib/hermes/run-recovery.ts", import.meta.url), "utf8");
  assert.ok(recovery.indexOf("$.takenOverAt") < recovery.indexOf("startSessionEventPump(session);"));
});
