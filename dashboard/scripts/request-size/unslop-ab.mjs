// Does the unslop directive (and the tone profile it carries) change answers?
// Sends the same chat prompts through ChatMock under four arms that differ only
// in what follows the real Breadboard system prompt:
//   none | compact | full | fullWithProfile (a deliberately odd test profile)
// and scores every answer with Breadboard's own prose scorer (lib/prose-score,
// lower is better) plus countable tone-profile markers.
//
//   node --experimental-strip-types scripts/request-size/unslop-ab.mjs --payload <file> \
//     --base-url http://127.0.0.1:<port>/v1 --model <id> [--out answers.json] [--arms none,compact,full,fullWithProfile]
//
// The server would attach the full skill by itself to any Breadboard system
// prompt; the assistant identity line is reworded in every arm so that only the
// directive this script appends is in play. Spends quota: prompts x arms calls.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scoreProse } from '../../src/lib/prose-score/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const payloadFile = flag('--payload');
const baseUrl = flag('--base-url');
const model = flag('--model');
const arms = flag('--arms', 'none,compact,full,fullWithProfile').split(',');
if (!payloadFile || !baseUrl || !model) {
  console.error('Usage: unslop-ab.mjs --payload <file> --base-url <ChatMock /v1 URL> --model <id> [--out file] [--arms a,b]');
  process.exit(1);
}

const PROMPTS = [
  'Why is the sky blue?',
  'Write a short LinkedIn post announcing that our student robotics club finished its first hydraulic arm.',
  'What are the pros and cons of remote work?',
  'Give me an overview of how transformers work in machine learning.',
  'Draft a short email to my professor asking for a three-day extension on my lab report.',
  'I keep procrastinating on my thesis. Any advice?',
];

const venv = path.join(repo, 'chatmock', '.venv', 'Scripts', 'python.exe');
const python = fs.existsSync(venv) ? venv : path.join(repo, 'chatmock', '.venv', 'bin', 'python');
const raw = execFileSync(python, [path.join(here, 'unslop_directives.py'), path.join(here, 'tone-profile-fixture.md')], {
  cwd: path.join(repo, 'chatmock'), encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PYTHONPATH: path.join(repo, 'chatmock') },
});
const directives = JSON.parse(raw.slice(raw.indexOf('{')));

const MARKERS = ['You are Bread, the Breadboard assistant.', 'You are Bread, the assistant in Breadboard.', 'You are Breadboard’s screen-aware voice assistant.'];
let system = JSON.parse(fs.readFileSync(payloadFile, 'utf8')).system;
for (const marker of MARKERS) system = system.replaceAll(marker, 'You are Bread, the assistant of the Breadboard app.');
// One inert tool keeps the request on the agent passthrough (the council
// declines tool-carrying requests), like every real Breadboard turn.
const tools = [{ type: 'function', function: { name: 'noop', description: 'Does nothing. Never call it.', parameters: { type: 'object', properties: {} } } }];

function toneMarkers(text) {
  const words = text.split(/\s+/).filter(Boolean).length;
  return {
    words,
    startsRight: /^\s*Right,/.test(text),
    contractions: (text.replace(/’/g, "'").match(/\b\w+(?:n't|'re|'ve|'ll|'d|'m)\b|\b(?:it|that|there|here|what|who|he|she|let)'s\b/gi) ?? []).length,
    semicolons: (text.match(/;/g) ?? []).length,
    listLines: (text.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) ?? []).length,
    emDashes: (text.match(/—/g) ?? []).length,
    curlyQuotes: (text.match(/[“”‘’]/g) ?? []).length,
  };
}

const answers = [];
for (const arm of arms) {
  const directive = arm === 'none' ? '' : directives[arm];
  if (arm !== 'none' && !directive) throw new Error(`No directive for arm ${arm}`);
  for (const [index, prompt] of PROMPTS.entries()) {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local', 'X-Session-Id': `unslop-ab-${arm}`, 'X-Breadboard-Origin': 'unslop-ab' },
      body: JSON.stringify({
        model, stream: false, tools, tool_choice: 'none', reasoning_effort: 'low',
        messages: [{ role: 'system', content: directive ? `${system}\n\n${directive}` : system }, { role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(600_000),
    });
    if (!response.ok) throw new Error(`${arm} #${index}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
    const body = await response.json();
    const text = body.choices?.[0]?.message?.content ?? '';
    const score = scoreProse(text);
    answers.push({ arm, prompt, text, score: score.score, top: score.topPatterns.slice(0, 4).map(p => `${p.id}x${p.count}`), ...toneMarkers(text),
      promptTokens: body.usage?.prompt_tokens ?? 0 });
    process.stderr.write(`${arm} #${index + 1} score ${score.score} words ${answers.at(-1).words}\n`);
  }
}

const mean = (rows, key) => Math.round((10 * rows.reduce((sum, row) => sum + Number(row[key]), 0)) / rows.length) / 10;
const summary = Object.fromEntries(arms.map(arm => {
  const rows = answers.filter(answer => answer.arm === arm);
  return [arm, {
    directiveChars: arm === 'none' ? 0 : directives[arm].length,
    slopScore: mean(rows, 'score'), words: mean(rows, 'words'), emDashes: mean(rows, 'emDashes'), curlyQuotes: mean(rows, 'curlyQuotes'),
    contractions: mean(rows, 'contractions'), semicolons: mean(rows, 'semicolons'), listLines: mean(rows, 'listLines'),
    startsRight: `${rows.filter(row => row.startsRight).length}/${rows.length}`, promptTokens: mean(rows, 'promptTokens'),
  }];
}));
console.log(`${model} (real tone profile on disk: ${directives.realProfileExists ? 'yes' : 'no'})`);
console.table(summary);
const out = flag('--out');
if (out) fs.writeFileSync(out, JSON.stringify({ model, summary, answers }, null, 2));
