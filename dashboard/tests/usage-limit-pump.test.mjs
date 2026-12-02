// The real event pump, fed a scripted runtime: a turn that the provider
// refuses for a spent allowance must end as the usage-limit notice and a
// queued, timed continuation. Everything but the runtime's event source is real.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
// Next-provided aliases that plain Node cannot resolve.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,export {};', shortCircuit: true };
    if (specifier === 'next/server') return next('next/server.js', context);
    const candidate = specifier.startsWith('@/')
      ? new URL(`../src/${specifier.slice(2)}${path.extname(specifier) ? '' : '.ts'}`, import.meta.url)
      : /^\.{1,2}\//.test(specifier) && !path.extname(specifier) && context.parentURL?.startsWith('file:')
        ? new URL(`${specifier}.ts`, context.parentURL) : null;
    if (candidate && fs.existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
    return next(specifier, context);
  },
});

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-usage-limit-pump-'));
process.env.BREADBOARD_DATA_DIR = directory;
process.env.BREADBOARD_GOAL_HOME = path.join(directory, 'goals');
const {default: db} = await import('../src/lib/db.ts');
const {createConversation, reserveConversationTurn} = await import('../src/lib/conversations/store.ts');
const {createRuntimeSession, getRuntimeSessionById, setHermesSessionId} = await import('../src/lib/hermes/runtime-store.ts');
const {beginRuntimeRun, getRuntimeRun, parseRuntimeRunDispatch} = await import('../src/lib/hermes/run-store.ts');
const {currentRuntimeIdentity} = await import('../src/lib/hermes/session-service.ts');
const {buildSessionEventStream, waitForSessionEventPump} = await import('../src/lib/hermes/event-stream.ts');
const {PRE_DISPATCH_STREAM_TIMEOUT_MS} = await import('../src/lib/hermes/stream-supervisor.ts');
const {HermesRuntimeAdapter} = await import('../src/lib/agent-runtime/adapters/hermes.ts');
const {cancelTaskRecovery, taskRecoveryCurrent} = await import('../src/lib/hermes/task-recovery.ts');
const {activateGoalMode, readGoalModeState} = await import('../src/lib/goal-mode.ts');
test.after(async () => {
  // The pump hands off to short timers (goal continuation, cancelled recovery,
  // session hooks); let them find nothing to do before the database closes.
  await import('../src/lib/hooks/chat-completed.ts').catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  db.close();
  fs.rmSync(directory, {recursive:true, force:true});
});
db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES(1,'test','pump@example.test','x')").run();

const HOUR = 3_600_000;
let script = [];
HermesRuntimeAdapter.prototype.streamSession = async function* (_input, _signal, onConnected) {
  onConnected?.();
  for (const event of script) yield structuredClone(event);
};

function newSession() {
  const conversation = createConversation({userId:1, surface:'dashboard_terminal'});
  const row = createRuntimeSession({conversationId:conversation.id, surface:conversation.surface, userId:1,
    chatSessionId:null, agentName:'breadboard-assistant', clusterId:null, gardenId:null, pageSlug:null,
    workspaceKey:conversation.public_id, activeDirectory:directory, filesystemMode:'restricted'});
  setHermesSessionId(row.id, `external-${row.id}`);
  return { conversation, row };
}
function turn(dispatchExtra, model = 'groq/llama-4') {
  const {conversation, row} = newSession();
  const clientMessageId = `request-${conversation.id}`;
  const request = 'Summarise the attached minutes';
  reserveConversationTurn({conversation, clientMessageId, surface:conversation.surface, content:request});
  const run = beginRuntimeRun({runtimeSessionId:row.id, instruction:request, dispatch:{clientMessageId,
    conversationPublicId:conversation.public_id, modelIdentity:{modelID:model}, ...dispatchExtra(request, clientMessageId, conversation)}});
  return {conversation, row, run, clientMessageId, request};
}
const failedTurn = (sessionId, message) => [
  {type:'error', sessionId, timestamp:new Date().toISOString(), payload:{code:'hermes_turn_failed', message, recoverable:true}},
  {type:'session.status', sessionId, timestamp:new Date().toISOString(), payload:{status:'failed'}},
];
const assistant = s => db.prepare("SELECT status, content, metadata FROM conversation_messages WHERE conversation_id=? AND client_message_id=? AND role='assistant'")
  .get(s.conversation.id, s.clientMessageId);

test('a chat turn refused for a spent allowance ends as the notice and a continuation timed for the reset', async () => {
  const s = turn((request, id) => ({taskRecovery:{request, rootClientMessageId:id, turn:0}}));
  const session = currentRuntimeIdentity(s.row.id);
  assert.ok(session, 'the runtime session resolves');
  script = failedTurn(session.hermesSessionId, 'The usage limit has been reached; it resets in 2h 0m');
  const before = Date.now();
  await waitForSessionEventPump(session);
  const message = assistant(s);
  assert.equal(message.status, 'failed');
  const error = JSON.parse(message.metadata).error;
  assert.match(error, /^Your Groq usage limit was reached\. Please select a different provider to continue, or wait until .+ for Breadboard to continue automatically\.$/);
  const run = getRuntimeRun(s.run.id);
  assert.equal(run.status, 'error');
  const state = parseRuntimeRunDispatch(run).taskRecovery;
  assert.equal(state.pending, true);
  assert.equal(state.checkpoint.code, 'usage_limit_wait');
  assert.equal(state.checkpoint.message, error);
  assert.ok(state.checkpoint.usageLimit.resetAt >= before + 2 * HOUR && state.checkpoint.usageLimit.resetAt <= Date.now() + 2 * HOUR);
  assert.ok(state.checkpoint.notBefore > state.checkpoint.usageLimit.resetAt);
  assert.equal(taskRecoveryCurrent(s.conversation.id, s.run.id), true);
  cancelTaskRecovery(s.conversation.id);
});

test('a goal turn refused for a spent allowance pauses the goal until the reset', async () => {
  let goal;
  const s = turn((_request, _id, conversation) => {
    goal = activateGoalMode({conversationPublicId:conversation.public_id, objective:'Ship the importer'});
    return {goalMode:{enabled:true, goalId:goal.goal_id}};
  });
  const session = currentRuntimeIdentity(s.row.id);
  script = failedTurn(session.hermesSessionId, 'HTTP 429: Too many requests. Try again in 30 minutes');
  const before = Date.now();
  await waitForSessionEventPump(session);
  const state = readGoalModeState(s.conversation.public_id);
  assert.equal(state.status, 'usage_limited');
  assert.match(state.status_reason, /^Your Groq usage limit was reached\..+ for Breadboard to continue automatically\.$/);
  assert.ok(state.usage_limit_resume_at >= before + 30 * 60_000);
  const wait = parseRuntimeRunDispatch(getRuntimeRun(s.run.id)).goalUsageLimitWait;
  assert.equal(wait.pending, true);
  assert.equal(wait.goalId, goal.goal_id);
  assert.equal(wait.resumeAt, state.usage_limit_resume_at);
});

test('a turn nothing will continue names the time without promising to act on it', async () => {
  const s = turn(() => ({}));
  const session = currentRuntimeIdentity(s.row.id);
  script = failedTurn(session.hermesSessionId, 'The usage limit has been reached; it resets in 2h 0m');
  await waitForSessionEventPump(session);
  assert.match(JSON.parse(assistant(s).metadata).error,
    /^Your Groq usage limit was reached\. Please select a different provider to continue, or try again after .+\.$/);
});

test('an ordinary failure is left exactly as it was', async () => {
  const s = turn((request, id) => ({taskRecovery:{request, rootClientMessageId:id, turn:0}}));
  const session = currentRuntimeIdentity(s.row.id);
  script = failedTurn(session.hermesSessionId, 'The model returned an invalid tool call.');
  await waitForSessionEventPump(session);
  assert.equal(JSON.parse(assistant(s).metadata).error, 'The model returned an invalid tool call.');
  const state = parseRuntimeRunDispatch(getRuntimeRun(s.run.id)).taskRecovery;
  assert.equal(state.checkpoint?.usageLimit, undefined);
  cancelTaskRecovery(s.conversation.id);
});

test('a session read failure on the supervisor timer fails only the affected chat', { timeout: 7_000 }, async t => {
  const s = turn(() => ({}));
  const session = currentRuntimeIdentity(s.row.id);
  let listening = false;
  let injected = false;
  let aborted = false;
  const prepare = db.prepare;
  t.mock.method(db, 'prepare', function (sql, ...args) {
    if (listening && !injected && sql === 'SELECT * FROM hermes_runtime_sessions WHERE id = ?') {
      injected = true;
      throw new Error('injected session read failure');
    }
    return prepare.call(this, sql, ...args);
  });
  t.mock.method(HermesRuntimeAdapter.prototype, 'streamSession', async function* (_input, signal, onConnected) {
    onConnected?.();
    listening = true;
    await new Promise(resolve => {
      const deadline = setTimeout(resolve, 3_000);
      signal.addEventListener('abort', () => { aborted = true; clearTimeout(deadline); resolve(); }, { once: true });
    });
  });
  await waitForSessionEventPump(session);
  assert.ok(injected);
  assert.ok(aborted);
  assert.equal(assistant(s).status, 'failed');
  assert.match(JSON.parse(assistant(s).metadata).error, /session state/i);
  assert.equal(getRuntimeRun(s.run.id).status, 'error');
});

test('a failed pre-dispatch deadline closes its viewer without marking a run failed', { timeout: 5_000 }, async t => {
  const {row, conversation} = newSession();
  const session = currentRuntimeIdentity(row.id);
  const initialStatus = getRuntimeSessionById(row.id).status;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) =>
    schedule(callback, ms === PRE_DISPATCH_STREAM_TIMEOUT_MS ? 10 : ms, ...args));
  let listening = false;
  let injected = false;
  const prepare = db.prepare;
  t.mock.method(db, 'prepare', function (sql, ...args) {
    if (listening && !injected && sql.includes('FROM hermes_runs')) {
      injected = true;
      throw new Error('injected pre-dispatch read failure');
    }
    return prepare.call(this, sql, ...args);
  });
  t.mock.method(HermesRuntimeAdapter.prototype, 'streamSession', async function* (_input, signal, onConnected) {
    onConnected?.();
    listening = true;
    await new Promise(resolve => {
      const deadline = schedule(resolve, 2_000);
      signal.addEventListener('abort', () => { clearTimeout(deadline); resolve(); }, { once: true });
    });
  });
  const response = buildSessionEventStream(session, new AbortController().signal);
  assert.match(await response.text(), /session state/i);
  assert.ok(injected);
  assert.equal(getRuntimeSessionById(row.id).status, initialStatus);
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_messages WHERE conversation_id=?').get(conversation.id).n, 0);
});
