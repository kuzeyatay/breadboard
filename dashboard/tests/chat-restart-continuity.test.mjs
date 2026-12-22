// A chat whose dashboard is restarted, or stopped under memory pressure, while
// the agent is working must keep its place: no "Thinking" forever, no inline
// messages lost, no bare "This operation was aborted", and an interrupted
// turn that automatic recovery is still allowed to continue.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import Database from "better-sqlite3";
import ts from "typescript";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-restart-continuity-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;
const { default: db } = await import("../src/lib/db.ts");
const store = await import("../src/lib/conversations/store.ts");
const { persistAssistantProgress, readSavedAssistantProgress } = await import("../src/lib/conversations/live-progress.ts");
const { presentHermesSessionDetail } = await import("../src/lib/hermes/session-presentation.ts");
const {
  reconcileOrphanedPendingReplies,
  ORPHANED_REPLY_AFTER_MS,
  UNSTARTED_REPLY_MESSAGE,
} = await import("../src/lib/conversations/orphaned-replies.ts");
const { createRuntimeSession } = await import("../src/lib/hermes/runtime-store.ts");
const { beginRuntimeRun, finishRuntimeRun, queueRuntimeRunHeartbeat } = await import("../src/lib/hermes/run-store.ts");
const {
  streamReattachDecision,
  STREAM_REATTACH_WINDOW_MS,
  STREAM_CONNECTION_LOST_MESSAGE,
  isConnectionAbort,
} = await import("../src/lib/hermes/stream-reattach.ts");
const { RUNTIME_INACTIVITY_TIMEOUT_MS } = await import("../src/lib/hermes/stream-supervisor.ts");
const { compactVerificationForTranscript, TRANSCRIPT_COMMAND_OUTPUT_CHARS } = await import("../src/lib/hermes/transcript-evidence.ts");
const { explainFailure } = await import("../src/lib/failure-explanations.ts");
const { taskFailureCanRecover } = await import("../src/lib/hermes/task-recovery-policy.ts");

db.prepare("INSERT INTO users(id, username, email, password_hash) VALUES (1, 'reader', 'reader@example.test', 'x')").run();
after(() => { db.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

function newTurn({ responseStartedAt = new Date().toISOString(), metadata = {} } = {}) {
  const conversation = store.createConversation({ userId: 1, title: "Restart continuity", surface: "dashboard_terminal" });
  const clientMessageId = crypto.randomUUID();
  store.reserveConversationTurn({
    conversation, clientMessageId, surface: "dashboard_terminal", content: "continue",
    metadata: { responseStartedAt, ...metadata },
  });
  return { conversation, conversationId: conversation.id, clientMessageId };
}

function assistantRow(turn) {
  return db.prepare("SELECT status, metadata FROM conversation_message_reads WHERE conversation_id=? AND client_message_id=? AND role='assistant'")
    .get(turn.conversationId, turn.clientMessageId);
}

function presented(turn) {
  return presentHermesSessionDetail(store.getConversationById(turn.conversationId))
    .messages.find((message) => message.role === "assistant");
}

/** Pretend the reservation was last written by an earlier dashboard process. */
function ageReservation(turn, ms) {
  const stamp = new Date(Date.now() - ms).toISOString().replace("T", " ").slice(0, 19);
  db.prepare("UPDATE conversation_messages SET updated_at=? WHERE conversation_id=? AND client_message_id=? AND role='assistant'")
    .run(stamp, turn.conversationId, turn.clientMessageId);
}

function runFor(turn) {
  const session = createRuntimeSession({
    conversationId: turn.conversationId, surface: "dashboard_terminal", userId: 1, chatSessionId: null,
    agentName: "breadboard", clusterId: null, gardenId: null, pageSlug: null,
    workspaceKey: `test/${turn.conversationId}`, activeDirectory: dataRoot, filesystemMode: "restricted",
  });
  return beginRuntimeRun({ runtimeSessionId: session.id, instruction: "continue", dispatch: { clientMessageId: turn.clientMessageId } });
}

test("overlapping heartbeats write once after contention and never renew a finished run", async t => {
  const run = runFor(newTurn());
  const holder = new Database(db.name);
  t.after(() => holder.close());
  holder.exec("BEGIN IMMEDIATE");
  const first = queueRuntimeRunHeartbeat(run.id);
  assert.equal(queueRuntimeRunHeartbeat(run.id), first);
  holder.exec("COMMIT");
  assert.equal(await first, true);
  const stamp = db.prepare("SELECT heartbeat_at FROM hermes_runs WHERE id = ?").pluck();
  const written = stamp.get(run.id);
  assert.ok(written);
  holder.exec("BEGIN IMMEDIATE");
  holder.prepare("UPDATE hermes_runs SET status = 'completed' WHERE id = ?").run(run.id);
  const late = queueRuntimeRunHeartbeat(run.id);
  holder.exec("COMMIT");
  assert.equal(await late, false);
  assert.equal(stamp.get(run.id), written);
});

test("a reply reserved just before a restart is sent again instead of thinking forever", () => {
  const turn = newTurn();
  // Owned by this process: left alone.
  assert.equal(reconcileOrphanedPendingReplies({ conversationId: turn.conversationId }), 0);
  assert.equal(assistantRow(turn).status, "pending");

  // Written by the process that died: becomes the recoverable placeholder.
  ageReservation(turn, 10_000);
  assert.equal(reconcileOrphanedPendingReplies({ conversationId: turn.conversationId, processStartedAt: Date.now() - 5_000 }), 1);
  const row = assistantRow(turn);
  assert.equal(row.status, "aborted");
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.preDispatchReserved, true);
  assert.equal(metadata.error, "turn_dispatch_pending");

  // The viewer sees it still starting, with what it needs to send it again.
  const view = presented(turn);
  assert.equal(view.pending, true);
  assert.equal(view.interrupted, false);
  assert.equal(view.preDispatchRecovery?.agentMode, true);
});

test("an old unstarted reply says what happened and offers regenerate", () => {
  const turn = newTurn({ responseStartedAt: new Date(Date.now() - 45 * 60_000).toISOString() });
  ageReservation(turn, 44 * 60_000);
  assert.equal(reconcileOrphanedPendingReplies({ conversationId: turn.conversationId }), 1);
  const view = presented(turn);
  assert.equal(view.pending, false);
  assert.equal(view.failed, true);
  assert.equal(view.runtimeError, UNSTARTED_REPLY_MESSAGE);
});

test("replies something still owns are never settled", () => {
  const live = newTurn();
  runFor(live);
  ageReservation(live, ORPHANED_REPLY_AFTER_MS + 60_000);

  const delegated = newTurn({ metadata: { externalAgentOutcome: "running" } });
  ageReservation(delegated, ORPHANED_REPLY_AFTER_MS + 60_000);

  const garden = newTurn({ metadata: { gardenPreDispatch: true } });
  ageReservation(garden, ORPHANED_REPLY_AFTER_MS + 60_000);

  for (const turn of [live, delegated, garden]) {
    assert.equal(reconcileOrphanedPendingReplies({ conversationId: turn.conversationId }), 0);
    assert.equal(assistantRow(turn).status, "pending");
  }
});

test("a reply whose run ended without saving is failed with the interrupted explanation", () => {
  const turn = newTurn();
  const run = runFor(turn);
  finishRuntimeRun(run.id, "error");
  ageReservation(turn, 10_000);
  assert.equal(reconcileOrphanedPendingReplies({ conversationId: turn.conversationId, processStartedAt: Date.now() - 5_000 }), 1);
  const view = presented(turn);
  assert.equal(view.failed, true);
  assert.equal(view.runtimeError, explainFailure("runtime_run_abandoned"));
  assert.notEqual(view.runtimeError, "runtime_run_abandoned");
});

test("tool rows, notes and thinking saved live survive a pump hand-over", () => {
  const turn = newTurn();
  const calls = [
    { toolCallId: "call-1", toolName: "terminal_execute_command", success: true, completedAt: "2026-11-28T12:36:28Z" },
    { toolCallId: "call-2", toolName: "computer_use", success: true, completedAt: "2026-11-28T12:39:19Z" },
  ];
  persistAssistantProgress({ ...turn, reasoning: "Checking prior job status." });
  persistAssistantProgress({ ...turn, progressNotes: ["I'll continue the cleanup."] });
  persistAssistantProgress({ ...turn, toolCalls: calls });

  // What a replacement pump starts from.
  assert.deepEqual(readSavedAssistantProgress(turn), {
    reasoning: "Checking prior job status.",
    progressNotes: ["I'll continue the cleanup."],
    toolCalls: calls,
  });
  // What a viewer reopening the running chat sees.
  const view = presented(turn);
  assert.equal(view.pending, true);
  assert.deepEqual(view.tools.map((tool) => tool.toolCallId), ["call-1", "call-2"]);
  assert.deepEqual(view.progressNotes, ["I'll continue the cleanup."]);

  // A settled answer is never revived by a late checkpoint.
  store.failAssistantMessage({ ...turn, status: "failed", error: "x" });
  persistAssistantProgress({ ...turn, toolCalls: [] });
  assert.equal(JSON.parse(assistantRow(turn).metadata).toolCalls.length, 2);
  assert.equal(readSavedAssistantProgress(turn), null);
});

test("a pump that takes over a run starts from what the turn already showed", () => {
  // Run the production adoption code against the real store.
  const source = fs.readFileSync(new URL("../src/lib/hermes/event-stream.ts", import.meta.url), "utf8");
  const tree = ts.createSourceFile("event-stream.ts", source, ts.ScriptTarget.Latest, true);
  let initializer;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === "adoptSavedProgress") initializer = node.initializer.getText(tree);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(initializer, "adoptSavedProgress exists");
  const compiled = ts.transpileModule(`const adopt = ${initializer};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  const turn = newTurn();
  persistAssistantProgress({ ...turn, reasoning: "Checking prior job status." });
  persistAssistantProgress({ ...turn, progressNotes: ["I'll continue the cleanup."] });
  persistAssistantProgress({ ...turn, toolCalls: [
    { toolCallId: "call-1", toolName: "terminal_execute_command", success: true },
    { toolCallId: "call-2", toolName: "computer_use", success: true },
  ] });
  const pump = new Function("session", "parseRuntimeRunDispatch", "readSavedAssistantProgress", `
    let savedProgressAdopted = false, sawTurnOutput = false, reasoning = "";
    let streamRun = { id: "run" };
    const narrationSegments = [];
    // The new pump already heard one tool again from the reattached stream.
    const toolCalls = [{ toolCallId: "call-2", toolName: "computer_use", success: true }];
    ${compiled}
    adopt(); adopt();
    return { reasoning, narrationSegments, toolCalls, sawTurnOutput };
  `)(
    { row: { conversation_id: turn.conversationId } },
    () => ({ clientMessageId: turn.clientMessageId }),
    readSavedAssistantProgress,
  );
  assert.equal(pump.reasoning, "Checking prior job status.");
  assert.deepEqual(pump.narrationSegments, ["I'll continue the cleanup."]);
  // Saved tools first, in order; the one heard again is not doubled.
  assert.deepEqual(pump.toolCalls.map((call) => call.toolCallId), ["call-1", "call-2"]);
  assert.equal(pump.sawTurnOutput, true);
});

test("the pump adopts saved progress before it writes anything of its own", () => {
  const source = fs.readFileSync(new URL("../src/lib/hermes/event-stream.ts", import.meta.url), "utf8");
  const loop = source.slice(source.indexOf("for await (const event of subscribeAcrossRebinds())"));
  // Adopted right after the run is bound, before the first progress write.
  assert.ok(loop.indexOf("adoptSavedProgress();") > 0);
  assert.ok(loop.indexOf("adoptSavedProgress();") < loop.indexOf("persistAssistantProgress({"));
  // And by finalize, before the answer is saved.
  const finalize = source.slice(source.indexOf("const finalize = (status: string) => {"));
  assert.ok(finalize.indexOf("adoptSavedProgress();") < finalize.indexOf("persistAssistantOnce("));
  // A reattached stream's repeated tools are not counted twice.
  assert.match(source, /if \(toolCalls\.some\(\(call\) => call\.toolCallId === event\.payload\.toolCallId\)\) return;/);
});

// 2026-12-16: a garden turn ran 25 minutes, Breadboard restarted, and the pump
// that took it over heard nothing — so the turn was reported as "never sent any
// output" and its tool list was saved empty.
test("a taken-over turn that already showed work is never called silent", () => {
  const source = fs.readFileSync(new URL("../src/lib/hermes/event-stream.ts", import.meta.url), "utf8");
  const supervisor = source.slice(source.indexOf("silentStreamTimedOut = true;"), source.indexOf("runtimeSubscription.abort();\n    }), STREAM_SUPERVISOR_POLL_MS"));
  // Saved progress is adopted before the silence is described…
  assert.ok(supervisor.indexOf("adoptSavedProgress()") >= 0 && supervisor.indexOf("adoptSavedProgress()") < supervisor.indexOf("emit({"));
  // …and a turn that showed output reads as cut off partway, not silent.
  assert.match(supervisor, /decision\.kind === "silent_timeout" && sawTurnOutput/);
  assert.match(supervisor, /lost this turn partway through/);
});

test("a garden turn saves its tool rows while it runs, not only at the end", () => {
  const source = fs.readFileSync(new URL("../src/lib/hermes/garden-chat-adapter.ts", import.meta.url), "utf8");
  const completed = source.slice(source.indexOf('if (event.type === "tool.completed") {'));
  const push = completed.indexOf("toolCalls.push({");
  assert.ok(push > 0 && completed.indexOf("checkpointToolCalls();") > push, "each finished tool is checkpointed");
  assert.match(source, /persistAssistantProgress\(\{ conversationId: session\.row\.conversation_id, clientMessageId, toolCalls \}\)/);
  // Saved rows are what a replacement pump adopts.
  const turn = newTurn();
  persistAssistantProgress({ ...turn, progressNotes: ["Drafting the list."] });
  persistAssistantProgress({ ...turn, toolCalls: [{ toolCallId: "call-1", toolName: "web_search", success: true }] });
  assert.deepEqual(readSavedAssistantProgress(turn).toolCalls.map((call) => call.toolCallId), ["call-1"]);
  assert.deepEqual(readSavedAssistantProgress(turn).progressNotes, ["Drafting the list."]);
});

test("a broken connection is waited out only while the turn is still the agent's", () => {
  const base = {
    ownAbort: false, supervisorTimedOut: false, persisted: false, runActive: true,
    submitted: true, resourceFailure: false, attempts: 0, now: 1_000_000,
  };
  const first = streamReattachDecision(base);
  assert.deepEqual(first, { reattach: true, delayMs: 1_000, outageStartedAt: 1_000_000 });
  assert.equal(streamReattachDecision({ ...base, attempts: 3, outageStartedAt: 1_000_000 }).delayMs, 8_000);
  assert.equal(streamReattachDecision({ ...base, attempts: 12, outageStartedAt: 1_000_000 }).delayMs, 10_000);
  // Bounded, and inside the supervisor's own inactivity limit.
  assert.ok(STREAM_REATTACH_WINDOW_MS < RUNTIME_INACTIVITY_TIMEOUT_MS);
  assert.deepEqual(streamReattachDecision({ ...base, outageStartedAt: base.now - STREAM_REATTACH_WINDOW_MS }), { reattach: false });
  for (const blocker of [
    { ownAbort: true }, { supervisorTimedOut: true }, { persisted: true },
    { runActive: false }, { submitted: false }, { resourceFailure: true },
  ]) {
    assert.deepEqual(streamReattachDecision({ ...base, ...blocker }), { reattach: false }, JSON.stringify(blocker));
  }
});

test("a lost connection reads as one, and stays recoverable", () => {
  assert.equal(isConnectionAbort(new DOMException("This operation was aborted", "AbortError")), true);
  assert.equal(isConnectionAbort(new Error("This operation was aborted")), true);
  assert.equal(isConnectionAbort(new Error("Hermes gateway connection failed.")), false);
  // The old text could not be recovered automatically: it contains "aborted".
  assert.equal(taskFailureCanRecover({ code: "stream_error", message: "This operation was aborted" }), false);
  assert.equal(taskFailureCanRecover({ code: "runtime_connection_lost", message: STREAM_CONNECTION_LOST_MESSAGE }), true);
  // Already-saved failures with the bare text are shown with an explanation.
  assert.notEqual(explainFailure("This operation was aborted"), "This operation was aborted");
  assert.equal(explainFailure(STREAM_CONNECTION_LOST_MESSAGE), STREAM_CONNECTION_LOST_MESSAGE);
});

test("Runtime control timeouts are named timeouts, not bare aborts", () => {
  const source = fs.readFileSync(new URL("../src/lib/supervisor-control.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /setTimeout\(\s*\(\) => controller\.abort\(\)/);
  assert.match(source, /new DOMException\("Breadboard's Runtime control request timed out\.", "TimeoutError"\)/);
  const transport = fs.readFileSync(new URL("../src/lib/runtime-control-transport.ts", import.meta.url), "utf8");
  assert.match(transport, /error\.name === "TimeoutError"/);
});

test("command output reaches the chat view as an excerpt; the stored answer keeps it all", () => {
  const output = "x".repeat(200_000);
  const verification = {
    state: "verified",
    evidence: [
      { id: "e1", kind: "command", title: "Running command", success: true, details: { toolName: "terminal_execute_command", args: {}, result: output } },
      // Many short fields: no one string is long, the whole is.
      { id: "e2", kind: "command", title: "Listing", success: true, details: { toolName: "workspace_list",
        result: { entries: Array.from({ length: 400 }, (_, index) => ({ name: `file-${index}.txt`, size: index })) } } },
      { id: "e3", kind: "web_source", title: "Page", success: true, details: { result: "w".repeat(50_000) } },
      { id: "e4", kind: "command", title: "Patch", success: true, details: { toolName: "workspace_patch",
        args: { path: "Clean/app.mpr", patch: "p".repeat(20_000) }, result: { ok: true } } },
      { id: "e5", kind: "command", title: "Launch", success: true, details: { toolName: "agent_launch",
        args: { agent: "codex", brief: "b".repeat(5_000) }, result: { queued: true } } },
    ],
  };
  const view = compactVerificationForTranscript(verification);
  assert.ok(view.evidence[0].details.result.length < TRANSCRIPT_COMMAND_OUTPUT_CHARS + 100);
  const hidden = (200_000 - TRANSCRIPT_COMMAND_OUTPUT_CHARS).toLocaleString("en-US");
  assert.ok(view.evidence[0].details.result.endsWith(`${hidden} more characters not shown]`));
  assert.equal(typeof view.evidence[1].details.result, "string");
  assert.ok(view.evidence[1].details.result.length < TRANSCRIPT_COMMAND_OUTPUT_CHARS + 100);
  // Web evidence feeds the source list: untouched.
  assert.equal(view.evidence[2], verification.evidence[2]);
  // Long arguments are cut, short ones and the structure kept.
  assert.equal(view.evidence[3].details.args.path, "Clean/app.mpr");
  assert.ok(view.evidence[3].details.args.patch.length < TRANSCRIPT_COMMAND_OUTPUT_CHARS + 100);
  assert.deepEqual(view.evidence[3].details.result, { ok: true });
  // A launch's brief is read back to restore it: whole.
  assert.equal(view.evidence[4], verification.evidence[4]);
  // The input is not mutated, and nothing is copied when nothing is long.
  assert.equal(verification.evidence[0].details.result.length, 200_000);
  const small = { evidence: [{ kind: "command", details: { args: { command: "ls" }, result: { stdout: "ok" } } }] };
  assert.equal(compactVerificationForTranscript(small), small);

  // End to end through the transcript.
  const turn = newTurn();
  store.completeAssistantMessage({ ...turn, content: "Done.", metadata: { verification } });
  const stored = JSON.parse(assistantRow(turn).metadata).verification.evidence[0].details.result;
  assert.equal(stored.length, 200_000);
  const shown = presented(turn).verification.evidence[0].details.result;
  assert.ok(shown.length < TRANSCRIPT_COMMAND_OUTPUT_CHARS + 100);
});
