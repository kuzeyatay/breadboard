import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isUsageLimitFailure, isUsageLimitNotice, usageLimitProvider, usageLimitResetFromText, usageLimitNotice,
  formatUsageLimitTime, planUsageLimitWait, unknownResetWaitMs, MAX_USAGE_LIMIT_WAITS,
  USAGE_LIMIT_RESUME_MARGIN_MS } from '../src/lib/hermes/usage-limit-wait.ts';
import { taskRecoveryCheckpoint, taskFailureCanRecover } from '../src/lib/hermes/task-recovery-policy.ts';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-usage-limit-'));
process.env.BREADBOARD_DATA_DIR = directory;
process.env.BREADBOARD_GOAL_HOME = path.join(directory, 'goals');
const {default: db} = await import('../src/lib/db.ts');
const {createConversation, reserveConversationTurn, failAssistantMessage} = await import('../src/lib/conversations/store.ts');
const {createRuntimeSession} = await import('../src/lib/hermes/runtime-store.ts');
const {beginRuntimeRun, finishRuntimeRun, getRuntimeRun, parseRuntimeRunDispatch} = await import('../src/lib/hermes/run-store.ts');
const {recordTaskRecoveryOutcome, taskRecoveryCurrent, prepareTaskRecovery, taskRecoveryForContinuation, continueTaskRecovery,
  listPendingTaskRecoveries, usageLimitWaitElapsed, cancelTaskRecovery} = await import('../src/lib/hermes/task-recovery.ts');
const {activateGoalMode, accountGoalModeTurn, readGoalModeState, setGoalModeStatus} = await import('../src/lib/goal-mode.ts');
const {recordGoalUsageLimitWait, resumeUsageLimitedGoals} = await import('../src/lib/goal-usage-limit.ts');
test.after(() => { db.close(); fs.rmSync(directory, {recursive:true, force:true}); });
db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES(1,'test','limit@example.test','x')").run();

const CLOCK = {locale:'en-GB', timeZone:'UTC'};
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const HOUR = 3_600_000;
const CHATGPT_REFUSAL = 'The weekly Codex usage limit has been reached for the signed-in ChatGPT account; it resets in 2d 3h. Sign in with another ChatGPT account or pick a model from a different provider.';
const roomy = async () => ({spent:false, resetAt:null});
const noMeter = async () => ({spent:null, resetAt:null});

test('a spent allowance is recognised in every wording providers use, and ordinary failures are not', () => {
  for (const text of ['The usage limit has been reached', 'HTTP 429: Too Many Requests', 'rate_limit_error: This request would exceed your rate limit',
    'You exceeded your current quota, please check your plan', 'insufficient_quota', 'RESOURCE_EXHAUSTED: Quota exceeded for quota metric', "the plan's usage window is spent",
    'Claude AI usage limit reached|1796040000', 'Rate limited. Try again in 20s', CHATGPT_REFUSAL]) {
    assert.equal(isUsageLimitFailure({message:text}), true, text);
  }
  for (const text of ['HTTP 502, Error response', 'The PDF has not been published.', 'This operation was aborted', 'permission denied', 'BREADBOARD_RESOURCE_EXHAUSTED', 'out of memory']) {
    assert.equal(isUsageLimitFailure({message:text}), false, text);
  }
});

test('the refusals Breadboard has actually shown people are handled (wording from saved chats, addresses replaced)', () => {
  const day = 24 * HOUR;
  for (const [model, text, wait] of [
    ['gpt-6-luna', 'The weekly Codex usage limit has been reached for person@example.com; it resets in 6d 1h. Sign in with another ChatGPT account or pick a model from a different provider.', 6 * day + HOUR],
    ['gpt-5.6-sol', 'The 5-hour Codex usage limit has been reached for person@example.com; it resets in 3h 45m. Sign in with another ChatGPT account or pick a model from a different provider.', 3.75 * HOUR],
    ['gpt-5.6-luna-reserve', 'The weekly Codex usage limit has been reached for person@example.com; it resets in 21h 24m. Sign in with another ChatGPT account or pick a model from a different provider.', 21.4 * HOUR],
  ]) {
    assert.equal(isUsageLimitFailure({message:text}), true, text);
    const plan = planUsageLimitWait({modelId:model, failureText:text, now:NOW, clock:CLOCK});
    assert.equal(plan.providerLabel, 'ChatGPT');
    assert.equal(plan.resetAt, NOW + wait, text);
    assert.match(plan.notice, /^Your ChatGPT usage limit was reached\. Please select a different provider to continue, or wait until .+ for Breadboard to continue automatically\.$/);
  }
  // Google's spent quota states no reset, so it is looked at again in an hour.
  const google = planUsageLimitWait({modelId:'cliproxy/gemini-3.8-flash-tiered', failureText:'Resource has been exhausted (e.g. check quota).', now:NOW, clock:CLOCK});
  assert.equal(isUsageLimitFailure({message:'Resource has been exhausted (e.g. check quota).'}), true);
  assert.equal(google.notice, 'Your Gemini usage limit was reached. Please select a different provider to continue, or wait for the limit to reset. Breadboard will check again at 13:00 and continue automatically.');
  // A request too large for a per-minute window is not a spent allowance: waiting does not shrink it.
  assert.equal(isUsageLimitFailure({message:'Google refused this request because it is too large for the per minute token limit on gemini-3.8-flash-high. Your quota is not used up. A shorter chat, waiting a minute, or another model should work.'}), false);
});

test('the provider is named the way the person picked it', () => {
  assert.deepEqual(usageLimitProvider('cliproxy/claude-sonnet-5'), {id:'anthropic', label:'Claude'});
  assert.deepEqual(usageLimitProvider('gpt-5.6'), {id:'chatgpt', label:'ChatGPT'});
  assert.deepEqual(usageLimitProvider('cliproxy/gemini-3-pro'), {id:'google', label:'Gemini'});
  assert.deepEqual(usageLimitProvider('openrouter/anthropic/claude-sonnet-4.5'), {id:'other', label:'OpenRouter'});
  assert.deepEqual(usageLimitProvider('groq/llama-4'), {id:'other', label:'Groq'});
  assert.deepEqual(usageLimitProvider('default', 'The weekly Codex usage limit has been reached'), {id:'chatgpt', label:'ChatGPT'});
  assert.deepEqual(usageLimitProvider(undefined, 'quota exceeded'), {id:'other', label:'model provider'});
});

test('the reset time is read from each shape a refusal states it in', () => {
  assert.equal(usageLimitResetFromText(CHATGPT_REFUSAL, NOW), NOW + 51 * HOUR);
  assert.equal(usageLimitResetFromText('usage window is spent; it resets in about 3h', NOW), NOW + 3 * HOUR);
  assert.equal(usageLimitResetFromText('Rate limited. Try again in 20s', NOW), NOW + 20_000);
  assert.equal(usageLimitResetFromText('It resets in about 4 hours.', NOW), NOW + 4 * HOUR);
  assert.equal(usageLimitResetFromText('retry in 1 hour and 30 minutes', NOW), NOW + 1.5 * HOUR);
  assert.equal(usageLimitResetFromText('{"error":{"resets_in_seconds": 900}}', NOW), NOW + 900_000);
  assert.equal(usageLimitResetFromText('Retry-After: 120', NOW), NOW + 120_000);
  assert.equal(usageLimitResetFromText(`Claude AI usage limit reached|${(NOW + 2 * HOUR) / 1000}`, NOW), NOW + 2 * HOUR);
  assert.equal(usageLimitResetFromText('limit resets at 2026-11-30T17:00:00Z', NOW), NOW + 5 * HOUR);
  assert.equal(usageLimitResetFromText('It resets within the hour.', NOW), NOW + HOUR);
  const three = new Date(NOW); three.setHours(15, 0, 0, 0); if (three.getTime() <= NOW) three.setDate(three.getDate() + 1);
  assert.equal(usageLimitResetFromText('Your limit resets at 3pm', NOW), three.getTime());
  assert.equal(usageLimitResetFromText('The usage limit has been reached', NOW), null);
  // An absurd date is a misparse, not a wait of years.
  assert.equal(usageLimitResetFromText('resets at 2031-01-01T00:00:00Z', NOW), null);
});

test('every provider gets the same sentence with the time Breadboard continues', () => {
  for (const [model, label] of [['cliproxy/claude-sonnet-5','Claude'], ['gpt-5.6','ChatGPT'], ['cliproxy/gemini-3-pro','Gemini'], ['openrouter/x/y','OpenRouter']]) {
    const wait = planUsageLimitWait({modelId:model, failureText:'usage limit reached; it resets in 2h 30m', now:NOW, clock:CLOCK});
    assert.equal(wait.notice, `Your ${label} usage limit was reached. Please select a different provider to continue, or wait until 14:30 for Breadboard to continue automatically.`);
    assert.equal(wait.resetAt, NOW + 2.5 * HOUR);
    assert.equal(wait.resumeAt, NOW + 2.5 * HOUR + USAGE_LIMIT_RESUME_MARGIN_MS);
    assert.equal(isUsageLimitNotice(wait.notice), true);
    assert.equal(isUsageLimitFailure({message:wait.notice}), true);
  }
  assert.equal(formatUsageLimitTime(NOW + 20 * HOUR, NOW, CLOCK), 'tomorrow at 08:00');
  assert.equal(formatUsageLimitTime(NOW + 51 * HOUR, NOW, CLOCK), 'Wednesday 2 December at 15:00');
  assert.match(planUsageLimitWait({modelId:'gpt-5.6', failureText:CHATGPT_REFUSAL, now:NOW, clock:CLOCK}).notice,
    /^Your ChatGPT usage limit was reached\. Please select a different provider to continue, or wait until Wednesday 2 December at 15:00 for Breadboard to continue automatically\.$/);
});

test('the later of the stated and metered resets wins, and an unstated reset is looked at again', () => {
  const weekly = planUsageLimitWait({modelId:'cliproxy/claude-sonnet-5', failureText:'usage limit reached, resets in 1h', meterResetAt:NOW + 30 * HOUR, now:NOW, clock:CLOCK});
  assert.equal(weekly.resetAt, NOW + 30 * HOUR);
  const metered = planUsageLimitWait({modelId:'cliproxy/claude-sonnet-5', failureText:'The usage limit has been reached', meterResetAt:NOW + 4 * HOUR, now:NOW, clock:CLOCK});
  assert.match(metered.notice, /wait until 16:00 for Breadboard to continue automatically\.$/);
  const unknown = planUsageLimitWait({modelId:'openrouter/x/y', failureText:'insufficient_quota', now:NOW, clock:CLOCK});
  assert.equal(unknown.resetAt, undefined);
  assert.equal(unknown.resumeAt, NOW + HOUR);
  assert.equal(unknown.notice, 'Your OpenRouter usage limit was reached. Please select a different provider to continue, or wait for the limit to reset. Breadboard will check again at 13:00 and continue automatically.');
  assert.equal(planUsageLimitWait({modelId:'openrouter/x/y', failureText:'insufficient_quota', previousWaits:2, now:NOW}).resumeAt, NOW + 4 * HOUR);
  assert.equal(unknownResetWaitMs(40), 8 * HOUR);
  assert.match(usageLimitNotice({providerLabel:'Claude', resetKnown:false, automatic:false}), /or try again once the limit has reset\.$/);
  assert.equal(usageLimitNotice({providerLabel:'Claude', resumeAt:NOW + 2 * HOUR, resetKnown:true, automatic:false, now:NOW, clock:CLOCK}),
    'Your Claude usage limit was reached. Please select a different provider to continue, or try again after 14:00.');
});

test('the recovery policy waits for a usage limit instead of stopping, up to a bound', () => {
  const failure = {code:'hermes_turn_failed', message:CHATGPT_REFUSAL};
  assert.equal(taskFailureCanRecover(failure), false);
  assert.equal(taskRecoveryCheckpoint({status:'failed', failure, tools:[], turn:0}).stopped, 'requires_user_or_external_change');
  const wait = planUsageLimitWait({modelId:'gpt-5.6', failureText:CHATGPT_REFUSAL, now:NOW});
  const decision = taskRecoveryCheckpoint({status:'failed', failure, tools:[], turn:0, usageLimitWait:wait, now:NOW});
  assert.equal(decision.stopped, undefined);
  assert.equal(decision.checkpoint.code, 'usage_limit_wait');
  assert.equal(decision.checkpoint.notBefore, NOW + 51 * HOUR + USAGE_LIMIT_RESUME_MARGIN_MS);
  // Past the turn budget for ordinary failures, a wait still queues: it is not an attempt.
  assert.ok(taskRecoveryCheckpoint({status:'failed', failure, tools:[], turn:99, usageLimitWait:wait}).checkpoint);
  assert.equal(taskRecoveryCheckpoint({status:'failed', failure, tools:[], turn:0, usageLimitWait:{...wait, waits:MAX_USAGE_LIMIT_WAITS + 1}}).stopped, 'usage_limit_wait_exhausted');
  assert.equal(taskRecoveryCheckpoint({status:'aborted', failure, tools:[], turn:0, usageLimitWait:wait}).stopped, 'cancelled');
});

function limitedChat({model = 'cliproxy/claude-sonnet-5', message = 'HTTP 429: The usage limit has been reached; it resets in 5h 0m', now = NOW} = {}) {
  const conversation = createConversation({userId:1, surface:'dashboard_terminal'});
  const session = createRuntimeSession({conversationId:conversation.id, surface:conversation.surface, userId:1,
    chatSessionId:null, agentName:'breadboard-assistant', clusterId:null, gardenId:null, pageSlug:null,
    workspaceKey:conversation.public_id, activeDirectory:directory, filesystemMode:'restricted'});
  const clientMessageId = `request-${conversation.id}`;
  const request = 'Refactor the importer and run its tests';
  reserveConversationTurn({conversation, clientMessageId, surface:conversation.surface, content:request});
  const run = beginRuntimeRun({runtimeSessionId:session.id, instruction:request, dispatch:{clientMessageId,
    modelIdentity:{modelID:model}, variant:'high',
    taskRecovery:{request, rootClientMessageId:clientMessageId, turn:0, superAgent:true, yoloMode:true}}});
  const state = recordTaskRecoveryOutcome({runId:run.id, status:'failed', tools:[], failure:{code:'hermes_turn_failed', message}, now});
  failAssistantMessage({conversationId:conversation.id, clientMessageId, status:'failed', error:state.checkpoint?.message ?? message});
  finishRuntimeRun(run.id, 'error');
  return {conversation, session, run, clientMessageId, request, state};
}
const savedState = run => parseRuntimeRunDispatch(getRuntimeRun(run.id)).taskRecovery;
const shownError = s => JSON.parse(db.prepare("SELECT metadata FROM conversation_messages WHERE conversation_id=? AND client_message_id=? AND role='assistant'")
  .get(s.conversation.id, s.clientMessageId).metadata).error;

test('a chat that hits a limit is queued until the reset, shows the notice, and does not continue early', async () => {
  const s = limitedChat();
  assert.equal(s.state.pending, true);
  assert.equal(s.state.stopped, undefined);
  assert.equal(s.state.checkpoint.usageLimit.providerLabel, 'Claude');
  assert.equal(s.state.checkpoint.notBefore, NOW + 5 * HOUR + USAGE_LIMIT_RESUME_MARGIN_MS);
  assert.match(shownError(s), /^Your Claude usage limit was reached\. Please select a different provider to continue, or wait until .+ for Breadboard to continue automatically\.$/);
  assert.equal(taskRecoveryCurrent(s.conversation.id, s.run.id), true);
  let metered = 0;
  const meter = async () => { metered += 1; return {spent:false, resetAt:null}; };
  assert.equal(await usageLimitWaitElapsed(s.run.id, meter, NOW + 4 * HOUR), false);
  assert.equal(metered, 0, 'the meter is not read before the reset time');
  assert.equal(await usageLimitWaitElapsed(s.run.id, meter, NOW + 5 * HOUR + USAGE_LIMIT_RESUME_MARGIN_MS), true);
  assert.equal(metered, 1);
});

test('after the reset the same request continues on the same model without counting as a failed attempt', async () => {
  const s = limitedChat();
  assert.equal(await usageLimitWaitElapsed(s.run.id, roomy, NOW + 6 * HOUR), true);
  const input = prepareTaskRecovery(s.conversation.id, s.run.id);
  assert.equal(input.text, s.request);
  assert.equal(input.model, 'cliproxy/claude-sonnet-5');
  assert.equal(input.yoloMode, true);
  assert.equal(input.internalAgentContinuation, true);
  assert.match(input.surfaceContext.authorizedContext, /usage limit was reached\. That limit has now reset/);
  assert.doesNotMatch(input.surfaceContext.authorizedContext, /Diagnose and change the relevant cause/);
  assert.equal(taskRecoveryForContinuation(s.run.id).turn, 0);
  const dispatched = [];
  assert.equal(await continueTaskRecovery(s.conversation.id, s.run.id, async turn => { dispatched.push(turn); return {accepted:true}; }), true);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].clientMessageId, `recovery:${s.run.id}`);
  assert.equal(savedState(s.run).pending, false);
  // Dispatched once: a second sweep finds nothing left to continue.
  assert.equal(await continueTaskRecovery(s.conversation.id, s.run.id, async () => { throw new Error('dispatched twice'); }), false);
});

test('a launch after the reset passed finds the waiting chat and continues it', async () => {
  // Breadboard was closed: nothing in memory, only the saved run. The limit hit six hours ago.
  const s = limitedChat({now: Date.now() - 6 * HOUR});
  assert.ok(savedState(s.run).checkpoint.notBefore < Date.now());
  assert.ok(listPendingTaskRecoveries().some(row => row.id === s.run.id), 'the startup sweep picks the waiting chat up');
  assert.equal(await usageLimitWaitElapsed(s.run.id, roomy), true);
  const dispatched = [];
  assert.equal(await continueTaskRecovery(s.conversation.id, s.run.id, async turn => { dispatched.push(turn); return {accepted:true}; }), true);
  assert.equal(dispatched[0].text, s.request);
});

test('a launch before the reset keeps waiting', async () => {
  const s = limitedChat({now: Date.now() - HOUR});
  assert.ok(listPendingTaskRecoveries().some(row => row.id === s.run.id), 'still queued, so its timer is re-armed');
  assert.equal(await usageLimitWaitElapsed(s.run.id, roomy), false);
  assert.equal(savedState(s.run).pending, true);
  cancelTaskRecovery(s.conversation.id);
});

test('a meter that still shows the allowance spent moves the wait and corrects the time shown', async () => {
  const s = limitedChat();
  const due = NOW + 6 * HOUR;
  const weeklyReset = NOW + 40 * HOUR;
  assert.equal(await usageLimitWaitElapsed(s.run.id, async () => ({spent:true, resetAt:weeklyReset}), due), false);
  const state = savedState(s.run);
  assert.equal(state.pending, true);
  assert.equal(state.checkpoint.notBefore, weeklyReset + USAGE_LIMIT_RESUME_MARGIN_MS);
  assert.equal(state.checkpoint.usageLimit.resetAt, weeklyReset);
  assert.equal(shownError(s), state.checkpoint.usageLimit.notice);
  assert.notEqual(shownError(s), s.state.checkpoint.message);
  assert.equal(await usageLimitWaitElapsed(s.run.id, roomy, weeklyReset), false);
  assert.equal(await usageLimitWaitElapsed(s.run.id, roomy, weeklyReset + USAGE_LIMIT_RESUME_MARGIN_MS), true);
  // A provider without a meter continues on the clock alone.
  const other = limitedChat({model:'openrouter/x/y', message:'HTTP 429: rate limited, try again in 2 minutes'});
  assert.equal(other.state.checkpoint.usageLimit.providerLabel, 'OpenRouter');
  assert.equal(await usageLimitWaitElapsed(other.run.id, noMeter, NOW + 4 * 60_000), true);
});

test('choosing another provider and sending a message ends the wait', async () => {
  const s = limitedChat();
  reserveConversationTurn({conversation:s.conversation, clientMessageId:'typed-with-another-model', surface:s.conversation.surface, content:'continue'});
  assert.equal(taskRecoveryCurrent(s.conversation.id, s.run.id), false);
  assert.equal(await continueTaskRecovery(s.conversation.id, s.run.id, async () => { throw new Error('must not dispatch'); }), false);
});

test('Stop ends the wait', async () => {
  const s = limitedChat();
  cancelTaskRecovery(s.conversation.id);
  assert.equal(taskRecoveryCurrent(s.conversation.id, s.run.id), false);
  assert.equal(await usageLimitWaitElapsed(s.run.id, async () => ({spent:true, resetAt:NOW + 99 * HOUR}), NOW + 6 * HOUR), false);
  assert.equal(savedState(s.run).stopped, 'cancelled');
});

test('hitting the limit again after continuing waits again and counts the waits', () => {
  const s = limitedChat();
  const next = taskRecoveryForContinuation(s.run.id);
  const run = beginRuntimeRun({runtimeSessionId:s.session.id, instruction:s.request, dispatch:{clientMessageId:`recovery:${s.run.id}`,
    modelIdentity:{modelID:'cliproxy/claude-sonnet-5'}, taskRecovery:next}});
  const again = recordTaskRecoveryOutcome({runId:run.id, status:'failed', tools:[], failure:{code:'hermes_turn_failed', message:'The usage limit has been reached; it resets in 1h 0m'}, now:NOW});
  assert.equal(again.pending, true);
  assert.equal(again.checkpoint.usageLimit.waits, 2);
  assert.equal(again.turn, 0);
  finishRuntimeRun(run.id, 'error');
});

function limitedGoal(resumeAt) {
  const conversation = createConversation({userId:1, surface:'dashboard_terminal'});
  const session = createRuntimeSession({conversationId:conversation.id, surface:conversation.surface, userId:1,
    chatSessionId:null, agentName:'breadboard-assistant', clusterId:null, gardenId:null, pageSlug:null,
    workspaceKey:conversation.public_id, activeDirectory:directory, filesystemMode:'restricted'});
  const goal = activateGoalMode({conversationPublicId:conversation.public_id, objective:'Ship the importer'});
  const run = beginRuntimeRun({runtimeSessionId:session.id, instruction:'Ship the importer', dispatch:{clientMessageId:`goal-turn-${conversation.id}`,
    modelIdentity:{modelID:'gpt-5.6'}, goalMode:{enabled:true, goalId:goal.goal_id}}});
  const wait = planUsageLimitWait({modelId:'gpt-5.6', failureText:CHATGPT_REFUSAL, now:resumeAt - 51 * HOUR - USAGE_LIMIT_RESUME_MARGIN_MS});
  const accounted = accountGoalModeTurn({conversationPublicId:conversation.public_id, goalId:goal.goal_id, startedAt:run.started_at, runId:run.id,
    outcome:'usage_limited', failureCode:'hermes_turn_failed', failureMessage:wait.notice, usageLimitResumeAt:wait.resumeAt});
  recordGoalUsageLimitWait(run.id, goal.goal_id, wait);
  finishRuntimeRun(run.id, 'error');
  return {conversation, goal, run, wait, accounted};
}

test('a goal stopped by a limit resumes by itself once the reset has passed, also after a restart', async () => {
  const g = limitedGoal(NOW);
  assert.equal(g.accounted.status, 'usage_limited');
  assert.equal(g.accounted.usage_limit_resume_at, NOW);
  assert.match(g.accounted.status_reason, /^Your ChatGPT usage limit was reached\./);
  const continued = [];
  const continueGoal = id => continued.push(id);
  assert.equal(await resumeUsageLimitedGoals({meter:roomy, now:NOW - 60_000, continueGoal}), 0);
  assert.equal(readGoalModeState(g.conversation.public_id).status, 'usage_limited');
  // Still spent on the meter: stay limited, with the corrected time.
  assert.equal(await resumeUsageLimitedGoals({meter:async () => ({spent:true, resetAt:NOW + 3 * HOUR}), now:NOW + 1, continueGoal}), 0);
  const deferred = readGoalModeState(g.conversation.public_id);
  assert.equal(deferred.status, 'usage_limited');
  assert.equal(deferred.usage_limit_resume_at, NOW + 3 * HOUR + USAGE_LIMIT_RESUME_MARGIN_MS);
  assert.equal(await resumeUsageLimitedGoals({meter:roomy, now:NOW + 2 * HOUR, continueGoal}), 0);
  assert.equal(await resumeUsageLimitedGoals({meter:roomy, now:NOW + 4 * HOUR, continueGoal}), 1);
  assert.deepEqual(continued, [g.conversation.id]);
  const resumed = readGoalModeState(g.conversation.public_id);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.status_reason, undefined);
  assert.equal(resumed.usage_limit_resume_at, undefined);
  assert.equal(await resumeUsageLimitedGoals({meter:roomy, now:NOW + 5 * HOUR, continueGoal}), 0, 'resumed once');
});

test('a goal the person paused or resumed themselves is left alone', async () => {
  const g = limitedGoal(NOW);
  setGoalModeStatus({conversationPublicId:g.conversation.public_id, status:'active'});
  const continued = [];
  assert.equal(await resumeUsageLimitedGoals({meter:roomy, now:NOW + HOUR, continueGoal:id => continued.push(id)}), 0);
  assert.deepEqual(continued, []);
  assert.equal(parseRuntimeRunDispatch(getRuntimeRun(g.run.id)).goalUsageLimitWait.pending, false);
});

test('the real timer continues an open Breadboard at the reset time, not before', async () => {
  const s = limitedChat({model:'groq/llama-4', message:'HTTP 429: rate limit reached, try again in 2s', now:Date.now()});
  const due = savedState(s.run).checkpoint.notBefore;
  const dispatched = [];
  const {scheduleTaskRecovery} = await import('../src/lib/hermes/task-recovery.ts');
  scheduleTaskRecovery(s.conversation.id, s.run.id, {meter:noMeter,
    dispatchTurn: async turn => { dispatched.push({at:Date.now(), turn}); return {accepted:true}; }});
  await new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now() - 1_500)));
  assert.equal(dispatched.length, 0, 'nothing is sent while the limit still holds');
  await new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now()) + 1_500));
  assert.equal(dispatched.length, 1, 'continued by itself once the reset passed');
  assert.ok(dispatched[0].at >= due);
  assert.equal(dispatched[0].turn.text, s.request);
  assert.equal(dispatched[0].turn.model, 'groq/llama-4');
  assert.equal(savedState(s.run).pending, false);
});

test('a Breadboard that was closed over the reset continues on its next launch, in a new process', async () => {
  const {spawnSync} = await import('node:child_process');
  const {pathToFileURL} = await import('node:url');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-usage-limit-restart-'));
  const src = file => JSON.stringify(pathToFileURL(path.resolve('src/lib', file)).href);
  const run = script => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
      {env:{...process.env, BREADBOARD_DATA_DIR:home, BREADBOARD_GOAL_HOME:path.join(home, 'goals')}, encoding:'utf8', timeout:60_000});
    const line = result.stdout.split(/\r?\n/).find(text => text.startsWith('RESULT '));
    assert.ok(line, `no result line. stdout: ${result.stdout.slice(-400)} stderr: ${result.stderr.slice(-1200)}`);
    return JSON.parse(line.slice(7));
  };
  try {
    // First session: a turn hits the limit, then Breadboard is closed.
    const first = run(`
      const {default: db} = await import(${src('db.ts')});
      const {createConversation, reserveConversationTurn, failAssistantMessage} = await import(${src('conversations/store.ts')});
      const {createRuntimeSession} = await import(${src('hermes/runtime-store.ts')});
      const {beginRuntimeRun, finishRuntimeRun} = await import(${src('hermes/run-store.ts')});
      const {recordTaskRecoveryOutcome} = await import(${src('hermes/task-recovery.ts')});
      db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES(1,'test','restart@example.test','x')").run();
      const conversation = createConversation({userId:1, surface:'dashboard_terminal'});
      const session = createRuntimeSession({conversationId:conversation.id, surface:conversation.surface, userId:1,
        chatSessionId:null, agentName:'breadboard-assistant', clusterId:null, gardenId:null, pageSlug:null,
        workspaceKey:conversation.public_id, activeDirectory:${JSON.stringify(home)}, filesystemMode:'restricted'});
      const request = 'Finish the quarterly report';
      reserveConversationTurn({conversation, clientMessageId:'typed-message-1', surface:conversation.surface, content:request});
      const run = beginRuntimeRun({runtimeSessionId:session.id, instruction:request, dispatch:{clientMessageId:'typed-message-1',
        modelIdentity:{modelID:'cliproxy/claude-sonnet-5'}, taskRecovery:{request, rootClientMessageId:'typed-message-1', turn:0}}});
      const state = recordTaskRecoveryOutcome({runId:run.id, status:'failed', tools:[],
        failure:{code:'hermes_turn_failed', message:'HTTP 429: The usage limit has been reached; try again in 3s'}});
      failAssistantMessage({conversationId:conversation.id, clientMessageId:'typed-message-1', status:'failed', error:state.checkpoint.message});
      finishRuntimeRun(run.id, 'error');
      console.log('RESULT ' + JSON.stringify({runId:run.id, due:state.checkpoint.notBefore, notice:state.checkpoint.message}));
      db.close();
    `);
    assert.match(first.notice, /^Your Claude usage limit was reached\. Please select a different provider to continue, or wait until /);
    // What a launch does: the recovery sweep, with the model dispatch replaced by a recorder.
    const launch = waitMs => run(`
      const {default: db} = await import(${src('db.ts')});
      const {resumePendingTaskRecoveries} = await import(${src('hermes/task-recovery.ts')});
      const dispatched = [];
      const found = resumePendingTaskRecoveries({meter: async () => ({spent:false, resetAt:null}),
        dispatchTurn: async turn => { dispatched.push({text:turn.text, model:turn.model, id:turn.clientMessageId}); return {accepted:true}; }});
      await new Promise(resolve => setTimeout(resolve, ${waitMs}));
      console.log('RESULT ' + JSON.stringify({found, dispatched}));
      db.close();
      process.exit(0);
    `);
    // Relaunched while the limit still holds: it keeps waiting.
    if (Date.now() < first.due - 2_500) {
      const early = launch(300);
      assert.equal(early.found, 1);
      assert.deepEqual(early.dispatched, []);
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(0, first.due - Date.now()) + 500));
    // Relaunched after the reset passed while it was closed: it continues at once.
    const late = launch(1_500);
    assert.equal(late.found, 1);
    assert.deepEqual(late.dispatched, [{text:'Finish the quarterly report', model:'cliproxy/claude-sonnet-5', id:`recovery:${first.runId}`}]);
    // And only once: the next launch has nothing left to continue.
    assert.deepEqual(launch(300), {found:0, dispatched:[]});
  } finally {
    fs.rmSync(home, {recursive:true, force:true});
  }
});
