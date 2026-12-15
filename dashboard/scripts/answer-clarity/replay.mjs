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
import { componentPath } from "../runtime-v2-paths.mjs";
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
const { EXPLANATION_TURN_POLICY, isExplanationRequest, replyDepthPolicy } = await import('../../src/lib/hermes/explanation-turn.ts');
const WRITING_STYLE_TEACHER = candidate('writing-style-teacher.md');
const REPLY_DEFAULTS_TEACHER = candidate('reply-defaults-teacher.txt');
const WRITING_STYLE = candidate('writing-style.md');
const TIE_IN = candidate('tie-in.txt');
const REPLY_DEFAULTS = candidate('reply-defaults.txt');
const RESTATE = candidate('restate.txt');
const READER_VERSION = flag('--reader-version', 'v3');
const WRITING_STYLE_V2 = candidate(`writing-style-${READER_VERSION}.md`);
const REPLY_DEFAULTS_V2 = candidate(`reply-defaults-${READER_VERSION}.txt`);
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
const venv = componentPath(repo, 'chatmock', '.venv', 'Scripts', 'python.exe');
const python = fs.existsSync(venv) ? venv : componentPath(repo, 'chatmock', '.venv', 'bin', 'python');
const raw = execFileSync(python, [path.join(here, '..', 'request-size', 'unslop_directives.py'), path.join(here, '..', 'request-size', 'tone-profile-fixture.md')], {
  cwd: componentPath(repo, 'chatmock'), encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PYTHONPATH: componentPath(repo, 'chatmock') },
});
const compactDirective = JSON.parse(raw.slice(raw.indexOf('{'))).compact;

const MARKERS = ['You are Bread, the Breadboard assistant.', 'You are Bread, the assistant in Breadboard.', 'You are Breadboard’s screen-aware voice assistant.'];
function baseSystem(real) {
  let system = real ?? payload.system;
  for (const marker of MARKERS) system = system.replaceAll(marker, 'You are Bread, the assistant of the Breadboard app.');
  return system;
}

const DRAFT_ARM = { add: 'lean', 'add-pure': 'pure', merge: 'blind', merge2: 'blind', merge3: 'blind', 'merge-plain': 'blind-plain' };
const LEAN_SYSTEM_SECTIONS = ['# Breadboard assistant', '# Writing style', '# Sources and actions'];
const LEAN_TURN_SECTIONS = ['# user_identity', '# active_surface_context', '# automatically_retrieved_garden_evidence', '# active_garden_source_inventory'];
const ADD_STEP = candidate('add-step.txt');
const MERGE_STEP = candidate('merge-step.txt');
const MERGE2_STEP = candidate('merge2-step.txt');
const MERGE3_STEP = candidate('merge3-step.txt');
// merge3 replies with edits to the first answer instead of writing it out
// again: AFTER/ADD puts text after a quoted sentence, REPLACE/WITH swaps one.
// An edit whose quoted sentence is not in the answer is dropped and counted.
function applyEdits(draft, reply) {
  let text = draft;
  let applied = 0;
  let missed = 0;
  const blocks = reply.split(/\n(?=(?:AFTER|REPLACE):)/);
  for (const block of blocks) {
    const match = block.match(/^(AFTER|REPLACE):\s*([\s\S]*?)\n(ADD|ADD PARAGRAPH|WITH):\s*([\s\S]*)$/);
    if (!match) continue;
    const anchor = match[2].trim();
    const body = match[4].trim();
    const at = text.indexOf(anchor);
    if (!anchor || at < 0) { missed += 1; continue; }
    if (match[1] === 'REPLACE') text = text.slice(0, at) + body + text.slice(at + anchor.length);
    else text = text.slice(0, at + anchor.length) + (match[3] === 'ADD PARAGRAPH' ? '\n\n' : ' ') + body + text.slice(at + anchor.length);
    applied += 1;
  }
  return { text, applied, missed };
}
const MERGE_DROPPED = ['# server_capability_decision', '# loop_state', '# goal_mode', '# instruction_scope', '# relevant_skills', '# attention_alerts', '# conversation_memory_policy', '# structured_working_state', '# server_authorized_gardens'];
const BLIND_SECTIONS = ['# user_identity', '# selective_weak_cross_chat_memory', '# rolling_conversation_summary', '# recent_exact_conversation_messages'];
const ADD_PURE_STEP = candidate('add-pure-step.txt');

// A prompt is a run of sections, each opened by a line that starts with "# ".
function sections(text) {
  const parts = text.replace(/\r\n/g, '\n').split(/\n(?=# )/);
  return { intro: parts[0].startsWith('# ') ? '' : parts.shift(), parts };
}

function leanSystem(system) {
  const { intro, parts } = sections(system);
  // The intro is Hermes's identity paragraph; anything after its first blank
  // line belongs to the agent runtime and is not needed to write an answer.
  const kept = parts.filter(part => LEAN_SYSTEM_SECTIONS.some(heading => part.startsWith(`${heading}\n`)));
  if (kept.length !== LEAN_SYSTEM_SECTIONS.length) throw new Error('A lean section is missing from the system prompt');
  return [intro.split('\n\n')[0], ...kept].map(part => part.trim()).join('\n\n');
}

function leanUserMessage(content, headings = LEAN_TURN_SECTIONS) {
  const open = content.indexOf('\n\n<turn_context>');
  const typed = (open < 0 ? content : content.slice(0, open)).split("\n\nPages in the user's own Gardens that may be the same idea")[0];
  if (open < 0) return typed;
  const { parts } = sections(content.slice(open).replace(/\n<\/turn_context>\s*$/, ''));
  const kept = parts.filter(part => headings.some(heading => part.startsWith(`${heading}\n`))).map(part => part.trim());
  // The teaching note for a why/how question is a writing instruction, so it stays.
  if (content.includes(EXPLANATION_TURN_POLICY)) kept.push(EXPLANATION_TURN_POLICY);
  return kept.length ? `${typed}\n\n<turn_context>\n${kept.join('\n\n')}\n</turn_context>` : typed;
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
  // A turn built by build_real_testset.py carries the system prompt Breadboard
  // sent for it (its turn context is already on the user's message); a turn
  // from the older builder gets the one generic prompt.
  let system = baseSystem(turn.system);
  let directive = compactDirective;
  const messages = turn.messages.map(message => ({ ...message }));
  const last = messages.at(-1);
  // Tool results after the user's message stay where they were; the contract
  // goes on the user's message, the position Breadboard's turn context takes.
  const lastUser = Number.isInteger(turn.userIndex) ? messages[turn.userIndex] : messages.findLast(message => message.role === 'user');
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
  // gated: isolate the production cue from the rest of the recorded request.
  if (armName === 'gated') {
    const cue = replyDepthPolicy(turn.question);
    if (cue && !lastUser.content.includes(cue)) lastUser.content += `\n\n<turn_context>\n${cue}\n</turn_context>`;
  }
  // lean: the "blind" first answer. Only the sections that say who Bread is
  // and how to write and cite stay in the system prompt; of the turn context
  // only what the user is looking at stays (surface, the active Garden's own
  // evidence). Cross-Garden candidates, recent activity, memory of other chats
  // and the product and tool sections are left out.
  if (armName === 'lean') {
    if (!turn.system) throw new Error('lean needs a real-request turn (build_real_testset.py)');
    system = leanSystem(system);
    lastUser.content = leanUserMessage(lastUser.content);
  }
  // add: the second step. The whole real request, then the blind answer, then
  // one question: is there anything in the application context worth adding?
  // The blind answer itself is never rewritten; the reply is appended to it.
  // pure: the answer before Bread has looked anything up. The lean prompt, the
  // chat as the user saw it (questions and answers, no tool traffic), and none
  // of this turn's lookups or retrieved evidence. What the model knows, told
  // to this user. The add step then brings in everything that was fetched.
  // blind: the first layer of the three-layer design. Bread sees who it is, how
  // to write, this chat's earlier messages, what it remembers about the user,
  // and the message (with a highlighted excerpt when there is one). It does not
  // see what Breadboard can do, recent activity, pages from other Gardens,
  // retrieved evidence, or anything looked up for this turn. A why/how message
  // carries the teaching note. `blind-plain` is the same without that note.
  if (armName === 'blind' || armName === 'blind-plain') {
    if (!turn.system) throw new Error('blind needs a real-request turn (build_real_testset.py)');
    const raw = lastUser.content;
    const open = raw.indexOf('\n\n<turn_context>');
    const typed = (open < 0 ? raw : raw.slice(0, open)).split("\n\nPages in the user's own Gardens that may be the same idea")[0];
    // Older prompts carried the per-turn sections in the system message.
    const pool = [...sections(system).parts, ...(open < 0 ? [] : sections(raw.slice(open).replace(/\n<\/turn_context>\s*$/, '')).parts)];
    const kept = BLIND_SECTIONS.map(heading => pool.find(part => part.startsWith(`${heading}\n`))).filter(Boolean).map(part => part.trim());
    if (armName === 'blind' && isExplanationRequest(turn.question)) kept.push(EXPLANATION_TURN_POLICY);
    lastUser.content = kept.length ? `${typed}\n\n<turn_context>\n${kept.join('\n\n')}\n</turn_context>` : typed;
    const chat = messages.slice(0, turn.userIndex + 1).filter(message => message.role === 'user' || (message.role === 'assistant' && !message.tool_calls && message.content?.trim()));
    return {
      model, stream: false, reasoning_effort: effort === 'turn' ? (turn.effort ?? 'high') : effort,
      messages: [{ role: 'system', content: [leanSystem(system), directive].join('\n\n') }, ...chat],
    };
  }
  // merge: layers two and three. Bread now gets the whole real request (what
  // Breadboard can do, everything that was looked up, Garden pages, recent
  // activity) with its blind answer, and writes the answer the user will read:
  // the blind answer kept as it is, or one re-written answer with what the
  // rest contributes worked into it.
  // merge2: the same step without the 80,000 characters of feature
  // instructions. The short system prompt, the chat with everything that was
  // looked up, and the per-turn sections that carry knowledge (Garden
  // evidence, pages from other Gardens, recent activity, memory). Sections
  // that steer the agent loop rather than inform the answer are left out.
  if (armName === 'merge2' || armName === 'merge3') {
    const raw = lastUser.content;
    const open = raw.indexOf('\n\n<turn_context>');
    if (open >= 0) {
      const { parts } = sections(raw.slice(open).replace(/\n<\/turn_context>\s*$/, ''));
      const kept = parts.filter(part => part.startsWith('# ') && !MERGE_DROPPED.some(heading => part.startsWith(`${heading}\n`))).map(part => part.trim());
      lastUser.content = kept.length ? `${raw.slice(0, open)}\n\n<turn_context>\n${kept.join('\n\n')}\n</turn_context>` : raw.slice(0, open);
    }
    return {
      model, stream: false, reasoning_effort: armName === 'merge3' ? 'low' : 'medium', tools: payload.tools, tool_choice: 'none',
      messages: [{ role: 'system', content: [leanSystem(system), directive].join('\n\n') }, ...messages, { role: 'assistant', content: draft }, { role: 'user', content: armName === 'merge3' ? MERGE3_STEP : MERGE2_STEP }],
    };
  }
  if (armName === 'merge' || armName === 'merge-plain') {
    return {
      model, stream: false, reasoning_effort: 'medium', tools: payload.tools, tool_choice: 'none',
      messages: [{ role: 'system', content: `${system}\n\n${directive}` }, ...messages, { role: 'assistant', content: draft }, { role: 'user', content: MERGE_STEP }],
    };
  }
  if (armName === 'pure') {
    if (!turn.system) throw new Error('pure needs a real-request turn (build_real_testset.py)');
    lastUser.content = leanUserMessage(lastUser.content, ['# user_identity', '# active_surface_context']);
    const chat = messages.slice(0, turn.userIndex + 1).filter(message => message.role === 'user' || (message.role === 'assistant' && !message.tool_calls && message.content?.trim()));
    return {
      model, stream: false, reasoning_effort: effort === 'turn' ? (turn.effort ?? 'high') : effort,
      messages: [{ role: 'system', content: [leanSystem(system), directive].join('\n\n') }, ...chat],
    };
  }
  if (armName === 'add' || armName === 'add-pure') {
    return {
      model, stream: false, reasoning_effort: 'medium', tools: payload.tools, tool_choice: 'none',
      messages: [{ role: 'system', content: `${system}\n\n${directive}` }, ...messages, { role: 'assistant', content: draft }, { role: 'user', content: armName === 'add-pure' ? ADD_PURE_STEP : ADD_STEP }],
    };
  }
  // reader: the rebuilt writing harness on the real request. The Writing style
  // section and the reply defaults (with the Simplified-Technical-English rule)
  // are replaced by the build-up, conversational versions; the old why/how
  // teaching note goes, since the new section covers every turn; and the reader
  // ledger from reader_ledger.py joins the turn context.
  if (armName === 'reader') {
    if (!turn.ledgerText) throw new Error('reader needs a ledger: run reader_ledger.py on this test set first');
    system = replaceSection(system, '# Writing style', '# Sources and actions', WRITING_STYLE_V2);
    directive = trimmedDirective(REPLY_DEFAULTS_V2);
    if (READER_VERSION !== 'v2') {
      // The compact hard limits were written for rewriting supplied text; in an
      // explanation they forbid the hypothetical worked case and cap the length.
      directive = directive
        .replace('Never invent facts, numbers, examples, thresholds or citations.', 'Never invent facts, data, thresholds or citations; a clearly hypothetical illustration in an explanation is allowed.')
        .replace("Keep the request's language, structure and roughly its length.", "Keep the request's language. When rewriting text the user supplied, keep its structure and roughly its length.");
    }
    const content = lastUser.content.replace(`\n\n${EXPLANATION_TURN_POLICY}`, '').replace(EXPLANATION_TURN_POLICY, '');
    // --ledger-at question puts the ledger beside the question, where the old
    // teaching note sat; the default keeps it at the end of the turn context.
    const ledgerAtQuestion = flag('--ledger-at', 'context') === 'question' && content.includes('\n\n<turn_context>');
    lastUser.content = ledgerAtQuestion
      ? content.replace('\n\n<turn_context>', `\n\n<turn_context>\n${turn.ledgerText}\n</turn_context>\n\n<turn_context>`)
      : /\n<\/turn_context>\s*$/.test(content)
        ? content.replace(/\n<\/turn_context>\s*$/, `\n\n${turn.ledgerText}\n</turn_context>`)
        : `${content}\n\n<turn_context>\n${turn.ledgerText}\n</turn_context>`;
    return {
      model, stream: false, reasoning_effort: effort === 'turn' ? (turn.effort ?? 'high') : effort, tools: payload.tools, tool_choice: 'none',
      messages: [{ role: 'system', content: `${system}\n\n${directive}` }, ...messages],
    };
  }
  if (turn.system && !['current', 'gated', 'lean'].includes(armName)) throw new Error(`${armName} rewrites the generic prompt and is not defined for real-request turns`);
  if (armName === 'teacher' || armName === 'teacher2' || armName === 'teacher3') {
    system = replaceSection(system, '# Writing style', '# Sources and actions', WRITING_STYLE_TEACHER);
    directive = trimmedDirective(REPLY_DEFAULTS_TEACHER);
    lastUser.content += `\n\n<turn_context>\n${armName === 'teacher3' ? TEACHER3 : armName === 'teacher2' ? TEACHER2 : TEACHER}\n</turn_context>`;
  }
  if (!['current', 'contract', 'full', 'notes', 'full+notes', 'teacher', 'teacher2', 'teacher3', 'gated', 'lean'].includes(armName)) throw new Error(`Unknown arm ${armName}`);
  void last;
  return {
    model, stream: false, reasoning_effort: effort === 'turn' ? (turn.effort ?? 'high') : effort, tools: payload.tools, tool_choice: 'none',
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
  // The add arm builds on the blind answers of the "lean" arm.
  const draftFile = path.join(data, `run-${DRAFT_ARM[arm] ?? 'current'}${tag}-${model.replace(/[^\w.-]/g, '_')}.json`);
  const drafts = arm === 'restate' || DRAFT_ARM[arm] ? JSON.parse(fs.readFileSync(draftFile, 'utf8')) : null;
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
        const reply = body.choices?.[0]?.message?.content ?? '';
        const nothing = /^\s*(NONE|KEEP)\b/.test(reply) || !reply.trim();
        done[turn.id] = {
          ...(DRAFT_ARM[arm] ? { addition: nothing ? '' : reply.trim() } : {}),
          ...(arm === 'merge3' && !nothing ? { edits: applyEdits(drafts[turn.id].answer, reply) } : {}),
          answer: arm === 'merge3' ? (nothing ? drafts[turn.id].answer : applyEdits(drafts[turn.id].answer, reply).text) : arm.startsWith('merge') ? (nothing ? drafts[turn.id].answer : reply.trim()) : arm.startsWith('add') ? (nothing ? drafts[turn.id].answer : `${drafts[turn.id].answer.trim()}\n\n${reply.trim()}`) : reply,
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
