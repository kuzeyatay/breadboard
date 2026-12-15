import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composerMode, routesToPlanChat, toggleComposerMode } from '../src/lib/composer-mode.ts';
import { IMPLEMENT_PLAN_COMMAND, proposedPlan } from '../src/lib/proposed-plan.ts';

const dataRoot = mkdtempSync(join(tmpdir(), 'breadboard-plan-mode-'));
process.env.BREADBOARD_DATA_DIR = dataRoot;
const { default: db } = await import('../src/lib/db.ts');
const { listFirstPartySkills } = await import('../src/lib/hermes/skills.ts');
const { resolveCommandMessage, assignCommandTokens } = await import('../src/lib/hermes/commands.ts');
const { resolvePlanModeTurn } = await import('../src/lib/conversations/plan-mode.ts');
const store = await import('../src/lib/conversations/store.ts');
const { prepareTurn } = await import('../src/lib/hermes/dispatch-core.ts');
after(() => { db.close(); rmSync(dataRoot, { recursive: true, force: true }); });

const codexPlan = readFileSync(new URL('../../vendor/codex/codex-rs/collaboration-mode-templates/templates/plan.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

test('mode switches preserve the draft and other leading capabilities', () => {
  const original = '/office /reference:123 Build a report\nKeep this formatting.';
  const goal = toggleComposerMode(original, 'goal');
  assert.equal(composerMode(goal), 'goal');
  const plan = toggleComposerMode(goal, 'plan');
  assert.equal(plan, `/plan ${original}`);
  assert.equal(toggleComposerMode(plan, 'plan'), original);
  assert.equal(composerMode('/plan-mode something'), 'plan');
  assert.equal(toggleComposerMode('', 'goal'), '/goal ');
  assert.equal(composerMode('Explain /goal in a sentence'), null);
  assert.equal(toggleComposerMode('Explain /goal in a sentence', 'plan'), '/plan Explain /goal in a sentence');
});

test('planning is a separate, available skill on chat surfaces', () => {
  for (const surface of ['dashboard_terminal', 'garden_chat']) {
    const skill = listFirstPartySkills(surface, []).find((entry) => entry.slug === 'plan');
    assert.ok(skill);
    assert.equal(skill.classification, 'eligible_general');
    assert.equal(skill.availability, 'ready', skill.unavailableReasons.join('; '));
    assert.equal(skill.instructions.replaceAll('\r\n', '\n').split('\n---\n\n')[1], codexPlan);
  }
});

test('menu modes resolve into actual runtime guidance with the user request intact', async () => {
  for (const mode of ['goal', 'plan']) {
    const result = await resolveCommandMessage(null, toggleComposerMode('Design my garden', mode));
    assert.ok(result.invocations.some((entry) => entry.kind === 'skill' && entry.slug === mode));
    assert.equal(result.userText, 'Design my garden');
    if (mode === 'goal') assert.match(result.text, /create_goal/);
    else assert.ok(result.text.replaceAll('\r\n', '\n').includes(codexPlan.trimEnd()));
  }
});

test('existing planning shortcuts reach the same planning skill', async () => {
  assert.deepEqual(assignCommandTokens([
    { id: 'document:plan', kind: 'skill', slug: 'plan' },
    { id: 'breadboard:first-party/plan', kind: 'skill', slug: 'plan' },
  ]).map(item => item.token), ['skill-plan', 'plan']);
  for (const selector of ['/plan-mode', '/skill:plan-mode']) {
    const result = await resolveCommandMessage(null, selector + ' Explore options');
    assert.deepEqual(result.invocations.map(item => item.id), ['breadboard:first-party/plan']);
    assert.equal(result.userText, 'Explore options');
  }
});

test('active planning turns carry the exact Codex instructions at system level', async () => {
  const resolved = await resolveCommandMessage(null, '/plan Design my garden', undefined,
    { mode: 'knowledge', surface: 'garden_chat', planMode: true });
  assert.equal(resolved.planModeInstructions.replaceAll('\r\n', '\n'), codexPlan);
  assert.equal(resolved.text, 'Design my garden');
});

test('planning follow-ups bypass specialist dispatch until the chat leaves Plan Mode', () => {
  const history = [{ role: 'user', content: '/plan Old board command' }];
  assert.equal(routesToPlanChat('Make slides', history), false);
  assert.equal(routesToPlanChat('/plan Make slides', history), true);
  history.push({ role: 'user', planMode: true }, { role: 'assistant' }, { role: 'user' });
  assert.equal(routesToPlanChat('Schedule a reminder', history), true);
  assert.equal(routesToPlanChat(IMPLEMENT_PLAN_COMMAND, history), true);
  history.push({ role: 'user', planMode: false });
  assert.equal(routesToPlanChat('Make slides', history), false);
});

test('only completed plans can be implemented, including plans with code examples', () => {
  const body = '# Outline\n\n```txt\n</proposed_plan>\n```';
  const tagged = '<proposed_plan>\n' + body + '\n</proposed_plan>';
  assert.deepEqual(proposedPlan('That includes mobile.\n\n' + tagged), { preface: 'That includes mobile.', markdown: body });
  assert.equal(proposedPlan(tagged.slice(0, -1)), null);
  assert.equal(proposedPlan('```md\n' + tagged + '\n```'), null);
});

test('a chat keeps planning until its mode is switched, independently of other chats and later retries', () => {
  db.prepare("INSERT INTO users (username,email,password_hash) VALUES ('planner','planner@example.test','test')").run();
  const first = store.createConversation({ userId: 1 });
  const second = store.createConversation({ userId: 1 });
  function turn(conversation, action, text) {
    const clientMessageId = 'plan-test-' + action;
    const { userMessage } = store.reserveConversationTurn({ conversation, clientMessageId, content: text, surface: conversation.surface });
    const args = { conversationId: conversation.id, clientMessageId, orderIndex: userMessage.order_index, text };
    const result = resolvePlanModeTurn(args);
    store.completeAssistantMessage({ conversationId: conversation.id, clientMessageId, content: result.acknowledgement ?? 'Reply' });
    return { result, args };
  }
  assert.ok(turn(first, 'enter', '/plan').result.acknowledgement);
  assert.equal(turn(second, 'unrelated', 'Implement it').result.active, false);
  const followup = turn(first, 'revise', 'Implement it');
  assert.equal(followup.result.commandText, '/plan Implement it');
  const accepted = turn(first, 'accept', IMPLEMENT_PLAN_COMMAND);
  assert.equal(accepted.result.active, false);
  assert.equal(accepted.result.commandText, 'Implement the plan.');
  assert.equal(turn(first, 'next', 'Continue').result.active, false);
  assert.equal(resolvePlanModeTurn(followup.args).active, true);
});

test('planning a change does not request coding or destructive permissions', () => {
  const prepared = prepareTurn({ request: '/plan Delete every old file and implement a new API',
    surface: 'dashboard_terminal', userId: 1, workspaceRoot: dataRoot, grants: [], planMode: true, yoloMode: true });
  assert.equal(prepared.plan.requiresCoding, false);
  assert.equal(prepared.blocked, false);
  assert.deepEqual(prepared.pendingPermissions, []);
  assert.ok(!prepared.grant.grantedCapabilities.includes('destructive_filesystem'));
});
