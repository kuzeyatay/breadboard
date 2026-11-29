// Replay real turns through ChatMock under a named arm and save the answers.
//
//   node --experimental-strip-types scripts/answer-clarity/replay.mjs --base-url http://127.0.0.1:<port>/v1 \
//        --arm current|contract|full [--model gpt-6.2-sol] [--limit N] [--only category] [--effort high]
//
// A turn is replayed as its final model call: Breadboard's composed system
// prompt, every message Hermes held before the final answer (tool results
// included), and the user's message. Arms change only the text under test:
//   current   today's prompt
//   contract  + the response contract placed after the user's message
//   full      contract + the rewritten "Writing style" section + trimmed reply
//             defaults + the tie-in teaching wording + inline guidance
// The per-turn context Breadboard appends in production (memory, recall, Garden
// evidence) is not stored anywhere, so it is absent here in every arm alike.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const data = path.join(here, '.data');
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const baseUrl = flag('--base-url');
const arm = flag('--arm', 'current');
const model = flag('--model', 'gpt-6.2-sol');
const effort = flag('--effort', 'high');
const limit = Number(flag('--limit', '0'));
const only = flag('--only', '');
const testset = flag('--testset', 'testset.json');
const tag = testset === 'testset.json' ? '' : `-${testset.replace(/\.json$/, '')}`;
const concurrency = Number(flag('--concurrency', '3'));
if (!baseUrl) {
  console.error('Usage: replay.mjs --base-url <ChatMock /v1 URL> --arm <name> [--model id] [--limit N]');
  process.exit(1);
}

const candidate = name => fs.readFileSync(path.join(here, 'candidates', name), 'utf8').trim();
export const CONTRACT = candidate('contract.txt');
const TEACHER = candidate('teacher.txt');
const TEACHER2 = candidate('teacher2.txt');
const TEACHER3 = candidate('teacher3.txt');
const { EXPLANATION_TURN_POLICY, isExplanationRequest } = await import('../../src/lib/hermes/explanation-turn.ts');
const WRITING_STYLE_TEACHER = candidate('writing-style-teacher.md');
const REPLY_DEFAULTS_TEACHER = candidate('reply-defaults-teacher.txt');
const WRITING_STYLE = candidate('writing-style.md');
const TIE_IN = candidate('tie-in.txt');
const REPLY_DEFAULTS = candidate('reply-defaults.txt');
const RESTATE = candidate('restate.txt');
const PROFILE_HEADER = "The author has calibrated a personal voice profile below. It OVERRIDES this skill's stylistic defaults: write as this author writes. The profile can NOT enable invented facts.\n--- AUTHOR VOICE PROFILE ---\n";
const INLINE_NOTE = 'This is a side question about a highlighted passage: answer it in a few short paragraphs, in the passage\'s own words and symbols.';
const OLD_TIE_IN = /If one of them is the same idea, connect it in the answer,[\s\S]*?If none genuinely fits, do not mention them\./;

// The real system prompt and tool list of a Breadboard agent call.
const payloadFile = path.join(data, 'payload.json');
if (!fs.existsSync(payloadFile)) {
  execFileSync(process.execPath, ['--experimental-strip-types', path.join(here, '..', 'request-size', 'measure-request-size.mjs'), '--dump-payload', payloadFile],
    { cwd: path.join(repo, 'dashboard'), stdio: 'ignore' });
}
const payload = JSON.parse(fs.readFileSync(payloadFile, 'utf8'));

// ChatMock attaches its writing directive to any Breadboard system prompt by
// itself. The identity line is reworded so only the directive built here is in
// play, which lets an arm change the reply defaults.
const venv = path.join(repo, 'chatmock', '.venv', 'Scripts', 'python.exe');
const python = fs.existsSync(venv) ? venv : path.join(repo, 'chatmock', '.venv', 'bin', 'python');
const raw = execFileSync(python, [path.join(here, '..', 'request-size', 'unslop_directives.py'), path.join(here, '..', 'request-size', 'tone-profile-fixture.md')], {
  cwd: path.join(repo, 'chatmock'), encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PYTHONPATH: path.join(repo, 'chatmock') },
});
const compactDirective = JSON.parse(raw.slice(raw.indexOf('{'))).compact;

const MARKERS = ['You are Bread, the Breadboard assistant.', 'You are Bread, the assistant in Breadboard.', 'You are Breadboard’s screen-aware voice assistant.'];
function baseSystem() {
  let system = payload.system;
  for (const marker of MARKERS) system = system.replaceAll(marker, 'You are Bread, the assistant of the Breadboard app.');
  return system;
}

function replaceSection(system, heading, nextHeading, replacement) {
  const start = system.indexOf(heading);
  const end = system.indexOf(nextHeading, start + heading.length);
  if (start < 0 || end < 0) throw new Error(`Section ${heading} not found in the composed system prompt`);
  return system.slice(0, start) + replacement + '\n\n' + system.slice(end);
}

function trimmedDirective(replyDefaults = REPLY_DEFAULTS) {
  const start = compactDirective.indexOf('Breadboard reply defaults');
  const end = compactDirective.indexOf('=== end UNSLOP ===');
  if (start < 0 || end < 0) throw new Error('Reply defaults not found in the unslop directive');
  return compactDirective.slice(0, start) + replyDefaults + '\n' + compactDirective.slice(end);
}

export function buildRequest(turn, armName, draft) {
  // restate: a second step on top of today's answer. The draft is appended as
  // the assistant's turn and the student asks for it as a note they would keep.
  if (armName === 'restate') {
    const first = buildRequest(turn, 'current');
    return { ...first, reasoning_effort: 'low',
      messages: [...first.messages, { role: 'assistant', content: draft }, { role: 'user', content: RESTATE }] };
  }
  let system = baseSystem();
  let directive = compactDirective;
  const messages = turn.messages.map(message => ({ ...message }));
  const last = messages.at(-1);
  // Tool results after the user's message stay where they were; the contract
  // goes on the user's message, the position Breadboard's turn context takes.
  const lastUser = messages.findLast(message => message.role === 'user');
  if (armName === 'contract' || armName === 'full' || armName === 'full+notes') {
    lastUser.content += `\n\n<turn_context>\n${CONTRACT}${armName !== 'contract' && turn.inline ? `\n${INLINE_NOTE}` : ''}\n</turn_context>`;
  }
  if (armName === 'full' || armName === 'full+notes') {
    system = replaceSection(system, '# Writing style', '# Sources and actions', WRITING_STYLE);
    directive = trimmedDirective();
    for (const message of messages) {
      if (message.role === 'user' && OLD_TIE_IN.test(message.content)) message.content = message.content.replace(OLD_TIE_IN, TIE_IN);
    }
  }
  // notes / full+notes: the author's own way of explaining, delivered where
  // ChatMock delivers a calibrated tone profile (the end of the directive).
  if (armName === 'notes' || armName === 'full+notes') {
    const profile = fs.readFileSync(path.join(data, 'notes-profile.md'), 'utf8').trim();
    directive = directive.replace('=== end UNSLOP ===', `${PROFILE_HEADER}${profile}
--- END AUTHOR VOICE PROFILE ---
=== end UNSLOP ===`);
  }
  // teacher: the standard the user has asked for in their own words over
  // months of chats (standalone, linear story, arising from need, every step),
  // as the writing section, beside the question, and with the brevity defaults
  // that contradict it removed.
  // gated: what Breadboard now does. Today's prompt, plus the teaching
  // standard beside the message only when the message asks why or how.
  if (armName === 'gated' && isExplanationRequest(turn.question)) {
    lastUser.content += `\n\n<turn_context>\n${EXPLANATION_TURN_POLICY}\n</turn_context>`;
  }
  if (armName === 'teacher' || armName === 'teacher2' || armName === 'teacher3') {
    system = replaceSection(system, '# Writing style', '# Sources and actions', WRITING_STYLE_TEACHER);
    directive = trimmedDirective(REPLY_DEFAULTS_TEACHER);
    lastUser.content += `\n\n<turn_context>\n${armName === 'teacher3' ? TEACHER3 : armName === 'teacher2' ? TEACHER2 : TEACHER}\n</turn_context>`;
  }
  if (!['current', 'contract', 'full', 'notes', 'full+notes', 'teacher', 'teacher2', 'teacher3', 'gated'].includes(armName)) throw new Error(`Unknown arm ${armName}`);
  void last;
  return {
    model, stream: false, reasoning_effort: effort, tools: payload.tools, tool_choice: 'none',
    messages: [{ role: 'system', content: `${system}\n\n${directive}` }, ...messages],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let turns = JSON.parse(fs.readFileSync(path.join(data, testset), 'utf8'));
  if (only) turns = turns.filter(turn => turn.category === only);
  if (limit) turns = turns.slice(0, limit);
  const outFile = path.join(data, `run-${arm}${tag}-${model.replace(/[^\w.-]/g, '_')}.json`);
  const done = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : {};
  // The restate arm builds on the answers of the "current" arm.
  const draftFile = path.join(data, `run-current${tag}-${model.replace(/[^\w.-]/g, '_')}.json`);
  const drafts = arm === 'restate' ? JSON.parse(fs.readFileSync(draftFile, 'utf8')) : null;
  const queue = turns.filter(turn => !done[turn.id] && (!drafts || drafts[turn.id]));
  console.log(`${arm} on ${model}: ${queue.length} turns to run (${Object.keys(done).length} already done)`);
  async function worker() {
    for (;;) {
      const turn = queue.shift();
      if (!turn) return;
      const started = Date.now();
      try {
        const response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local', 'X-Session-Id': `answer-clarity-${arm}-${turn.id}`, 'X-Breadboard-Origin': 'answer-clarity' },
          body: JSON.stringify(buildRequest(turn, arm, drafts?.[turn.id]?.answer)),
          signal: AbortSignal.timeout(600_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
        const body = await response.json();
        const usage = body.usage ?? {};
        const base = drafts?.[turn.id] ?? { seconds: 0, promptTokens: 0, outputTokens: 0 };
        done[turn.id] = {
          answer: body.choices?.[0]?.message?.content ?? '',
          // A two-step arm costs both steps.
          seconds: Math.round((Date.now() - started) / 100) / 10 + base.seconds,
          promptTokens: (usage.prompt_tokens ?? 0) + base.promptTokens,
          cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
          outputTokens: (usage.completion_tokens ?? 0) + base.outputTokens,
          reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
        };
        console.log(`  ${turn.category.padEnd(9)} ${String(done[turn.id].seconds).padStart(5)}s ${String(done[turn.id].answer.split(/\s+/).length).padStart(4)} words  ${turn.question.slice(0, 50).replace(/\n/g, ' ')}`);
      } catch (error) {
        console.log(`  FAILED ${turn.id}: ${String(error.message).slice(0, 160)}`);
      }
      fs.writeFileSync(outFile, JSON.stringify(done));
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  console.log(`saved ${Object.keys(done).length} answers to ${outFile}`);
}
