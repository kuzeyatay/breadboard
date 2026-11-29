// Score replayed answers and print one row per arm: quality next to cost.
//
//   node scripts/answer-clarity/judge.mjs --base-url http://127.0.0.1:<port>/v1 --arms current,contract,full \
//        [--model gpt-6.2-sol] [--judge cliproxy/claude-sonnet-5-5]
//
// Two model judgements per answer, made by a different model than the writer:
//   follow-up test  the judge plays the student, whose knowledge is what the
//                   conversation shows, and lists what they would still have to
//                   ask; it also says whether the question was answered, what
//                   was added that nobody asked for, and whether the student's
//                   real next message is already answered.
//   pairwise        arm vs "current", blind, order decided by the turn id.
// Plus free local counts. Judgements are cached per arm in .data/.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const data = path.join(here, '.data');
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const baseUrl = flag('--base-url');
const arms = flag('--arms', 'current').split(',');
const model = flag('--model', 'gpt-6.2-sol');
const judge = flag('--judge', 'cliproxy/claude-sonnet-5-5');
const concurrency = Number(flag('--concurrency', '4'));
if (!baseUrl) {
  console.error('Usage: judge.mjs --base-url <ChatMock /v1 URL> --arms a,b,c');
  process.exit(1);
}
const safe = text => text.replace(/[^\w.-]/g, '_');
const load = file => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});

// The example answer inside the candidate prompt is itself a test turn; scoring
// it would reward an arm for reciting its own example.
const turns = JSON.parse(fs.readFileSync(path.join(data, 'testset.json'), 'utf8'))
  .filter(turn => !turn.originalAnswer.includes('four possible input pairs'));
const runs = Object.fromEntries(arms.map(arm => [arm, load(path.join(data, `run-${arm}-${safe(model)}.json`))]));

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)} […]` : text);
function conversationFor(turn) {
  const spoken = turn.messages.filter(m => (m.role === 'user' || m.role === 'assistant') && m.content.trim());
  const earlier = spoken.slice(0, -1).slice(-6).map(m => `${m.role === 'user' ? 'STUDENT' : 'ASSISTANT'}: ${clip(m.content, 1500)}`);
  return `${earlier.length ? `Earlier in the conversation:\n${earlier.join('\n\n')}\n\n` : ''}The student's message (with any context the app attached):\n${clip(spoken.at(-1).content, 7000)}`;
}

const NOOP = [{ type: 'function', function: { name: 'noop', description: 'Does nothing. Never call it.', parameters: { type: 'object', properties: {} } } }];
async function ask(system, user) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local', 'X-Breadboard-Origin': 'answer-clarity-judge' },
        body: JSON.stringify({ model: judge, stream: false, tools: NOOP, tool_choice: 'none', reasoning_effort: 'low',
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = (await response.json()).choices?.[0]?.message?.content ?? '';
      return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    } catch (error) {
      if (attempt === 2) return { error: String(error.message).slice(0, 120) };
    }
  }
}

const READER_SYSTEM = `You are simulating one student. What this student knows is exactly what their own messages show, plus what the assistant already explained to them earlier in this conversation. Read the assistant's new answer once, as that student.
Return only JSON:
{"answersQuestion":"yes"|"partly"|"no","verdictFirst":true|false|null,"gaps":["..."],"extras":["..."],"followupAnswered":"yes"|"partly"|"no"|null}
- answersQuestion: does the answer address what the student actually asked?
- verdictFirst: if the student asked whether they are right or asked a yes/no question, does the answer give the verdict in its first sentence? null when the question is not of that kind.
- gaps: each item is one question this student would still have to ask in order to follow the answer: a term or symbol used without being explained to them, a step that was skipped, a claim with no reason, a procedure with no stated purpose. Short, concrete, at most 8. Empty when the student can follow everything.
- extras: ideas the answer adds that the question did not ask for and that are not needed to answer it. A connection to a page in the student's own Gardens is wanted and is never an extra. At most 6.
- followupAnswered: if the student's real next message is given, does this answer already answer it? null when none is given.`;

const PAIR_SYSTEM = `You compare two answers to the same student message. What the student knows is exactly what their own messages show, plus what the assistant already explained earlier. Pick the answer this student would follow more easily in one read while still getting a correct and complete answer to what they asked. Longer is not better; neither is shorter. Return only JSON: {"winner":"A"|"B"|"tie","reason":"one sentence"}`;

function localCounts(answer) {
  const prose = answer.replace(/```[\s\S]*?```/g, ' ');
  const lines = prose.split('\n');
  return {
    words: prose.split(/\s+/).filter(Boolean).length,
    bold: (prose.match(/\*\*[^*\n]+\*\*/g) ?? []).length,
    headings: lines.filter(line => /^#{1,6}\s/.test(line)).length,
    listLines: lines.filter(line => /^\s*(?:[-*•]|\d+[.)])\s+/.test(line)).length,
    boldOpening: /^\s*\*\*[^*\n]{20,}\*\*/.test(prose),
  };
}

for (const arm of arms) {
  const cacheFile = path.join(data, `judge-${arm}-${safe(model)}.json`);
  const cache = load(cacheFile);
  const queue = turns.filter(turn => runs[arm][turn.id] && !cache[turn.id]);
  async function worker() {
    for (;;) {
      const turn = queue.shift();
      if (!turn) return;
      const answer = runs[arm][turn.id].answer;
      const context = conversationFor(turn);
      const reader = await ask(READER_SYSTEM, `${context}\n\nThe assistant's new answer:\n${answer}${turn.nextUser ? `\n\nThe student's real next message was:\n${clip(turn.nextUser, 600)}` : ''}`);
      let pair = null;
      if (arm !== 'current' && runs.current?.[turn.id]) {
        const armIsA = parseInt(crypto.createHash('sha1').update(turn.id).digest('hex').slice(0, 2), 16) % 2 === 0;
        const [a, b] = armIsA ? [answer, runs.current[turn.id].answer] : [runs.current[turn.id].answer, answer];
        const verdict = await ask(PAIR_SYSTEM, `${context}\n\nANSWER A:\n${a}\n\nANSWER B:\n${b}`);
        pair = verdict.winner === 'tie' ? 'tie' : verdict.winner ? ((verdict.winner === 'A') === armIsA ? 'win' : 'loss') : null;
      }
      cache[turn.id] = { reader, pair };
      fs.writeFileSync(cacheFile, JSON.stringify(cache));
      process.stderr.write('.');
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
}
process.stderr.write('\n');

const mean = values => (values.length ? Math.round((100 * values.reduce((a, b) => a + b, 0)) / values.length) / 100 : null);
const median = values => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : null);
const share = (rows, test) => (rows.length ? `${Math.round((100 * rows.filter(test).length) / rows.length)}%` : '-');

function summarise(arm, subset, label) {
  const cache = load(path.join(data, `judge-${arm}-${safe(model)}.json`));
  const rows = subset.filter(turn => runs[arm][turn.id] && cache[turn.id]?.reader && !cache[turn.id].reader.error)
    .map(turn => ({ turn, run: runs[arm][turn.id], reader: cache[turn.id].reader, pair: cache[turn.id].pair, local: localCounts(runs[arm][turn.id].answer) }));
  if (!rows.length) return null;
  const check = rows.filter(row => row.reader.verdictFirst !== null && row.reader.verdictFirst !== undefined);
  const followed = rows.filter(row => row.reader.followupAnswered);
  const pairs = rows.filter(row => row.pair);
  return {
    arm: label ?? arm, n: rows.length,
    gaps: mean(rows.map(row => (row.reader.gaps ?? []).length)),
    gapsPer100w: mean(rows.map(row => (100 * (row.reader.gaps ?? []).length) / Math.max(40, row.local.words))),
    answered: share(rows, row => row.reader.answersQuestion === 'yes'),
    extras: mean(rows.map(row => (row.reader.extras ?? []).length)),
    verdictFirst: check.length ? `${check.filter(row => row.reader.verdictFirst).length}/${check.length}` : '-',
    followupAnswered: followed.length ? `${followed.filter(row => row.reader.followupAnswered === 'yes').length}/${followed.length}` : '-',
    vsCurrent: pairs.length ? `${pairs.filter(row => row.pair === 'win').length}-${pairs.filter(row => row.pair === 'tie').length}-${pairs.filter(row => row.pair === 'loss').length}` : '-',
    words: median(rows.map(row => row.local.words)),
    bold: mean(rows.map(row => row.local.bold)),
    headings: mean(rows.map(row => row.local.headings)),
    seconds: mean(rows.map(row => row.run.seconds)),
    promptTok: Math.round(mean(rows.map(row => row.run.promptTokens))),
    outTok: Math.round(mean(rows.map(row => row.run.outputTokens))),
  };
}

// Only turns every arm answered, so arms are compared on the same questions.
const common = turns.filter(turn => arms.every(arm => runs[arm][turn.id]));
console.log(`${model}, judged by ${judge}: ${common.length} turns answered by every arm`);
console.table(arms.map(arm => summarise(arm, common)).filter(Boolean));
if (argv.includes('--by-category')) {
  for (const category of [...new Set(common.map(turn => (turn.inline ? 'inline popup' : turn.category)))]) {
    const subset = common.filter(turn => (turn.inline ? 'inline popup' : turn.category) === category);
    console.log(category);
    console.table(arms.map(arm => summarise(arm, subset)).filter(Boolean).map(({ arm, n, gaps, answered, extras, vsCurrent, words }) => ({ arm, n, gaps, answered, extras, vsCurrent, words })));
  }
}
