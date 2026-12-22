// Opt-in synthetic conversations. Each new question sees the model's actual
// previous replies. The questions and review criteria never enter production.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { chatFixture } from '../request-size/chat-fixture.mjs';
import { replyKind } from '../../src/lib/hermes/explanation-turn.ts';
import { stripEmDashes } from '../../src/lib/prose-punctuation.ts';
import { chatTextSelectionQuestionPrompt } from '../../src/lib/chat-text-selection.ts';
import { mechanisms, selections as mechanismExcerpts } from './mechanisms.mjs';
import { orientationDialogues, orientationExcerpts, nestedDialogues } from './orientation-dialogues.mjs';
import { transfer } from './transfer.mjs';
import { dialogueFixture } from './dialogue-fixture.mjs';
import { technicalDialogues } from './technical-dialogues.mjs';
import { teachingThreads, teachingTurn } from './teaching-threads.mjs';

const selections = { ...mechanismExcerpts, ...orientationExcerpts };
const ordinary = {
  ...orientationDialogues,
  ...technicalDialogues,
  ...mechanisms,
  ...transfer,
  praise: [
    "I finally sang a whole song in front of my friends yesterday. I used to leave the room when somebody brought out the guitar.",
    "I think what helped was that nobody stopped what they were doing to listen.",
  ],
  quietfriend: [
    "My best friend is moving away. I keep thinking about how we won't bump into each other at the grocery store anymore.",
    "We have plans to call every week. Why doesn't that make me feel better?",
  ],
  language: [
    "My flatmate said 'I'm not against it' when I asked about getting a dog. Does that mean yes?",
    "What could I say to check, without pushing?",
  ],
  library: [
    "Our library got rid of late fees but still wants books back on time. What was the point of the fees then?",
    "So can we tell if more books get returned now?",
  ],
  idiom: [
    "My colleague said the proposal was a tough sell. Did they mean the price?",
    "They said it right after I asked if the team would accept working Saturdays.",
  ],
  subtext: [
    'In this story she puts two cups on the table after her husband dies, then puts one back. Why mention the second cup?',
    "I understand what happened. I meant what does it tell us about her?",
  ],
  empathy: [
    "I practiced the entire presentation and still blanked on the first slide. I don't really want tips right now.",
    "Everyone else kept talking like it was fine. That almost made it worse.",
  ],
  decision: [
    "I can go to a cheap class across town or an expensive one next door. Which should I choose?",
    "The far one costs 8 less per class but it's 5 each way by bus. I already own the supplies.",
  ],
  sequence: [
    "My bread browned outside but the middle is still sticky. How can both happen?",
    "When you say the middle needs time to set, what actually changes?",
  ],
  conditional: [
    "The forecast says 40 percent chance of rain. Does that mean it'll rain for 40 percent of the day?",
    "Can you give me a way to picture that percentage?",
  ],
  foreign: [
    "Leg in gewoon Nederlands uit waarom een wollen trui je warm houdt.",
    "Dus de trui maakt zelf warmte?",
  ],
  reference: [
    "A friend told me to listen to the bridge in a song. What am I listening for?",
    "Does every song have one?",
  ],
  expert: [
    "I know what a derivative is. Why can't I use the sign of the first derivative at a stationary point to classify it?",
    "What can I do if the second derivative vanishes there too?",
  ],
  voltage: [
    "In a resting neuron some sodium leaks in and some potassium leaks out. Why does the voltage stay near minus 70 mV?",
    "So the sodium-potassium pump is the thing that's keeping the resting voltage constant?",
    "Okay so take out the pump, would it be steady again? What would happen?",
  ],
  reservoir: [
    "What does the water tower do in a town where a pump fills the tower and the houses are downhill?",
    "What happens if the pump stops but people are still using water?",
  ],
  absence: [
    "What is the role of the compressor in a refrigerator?",
    "If you switched the compressor off, would the milk immediately get warm?",
  ],
  ordinary: [
    "What is an octave?",
    "What's the difference between a violin and a viola?",
    "Would you rather learn one of those or the piano?",
  ],
  day: [
    "If you got to be human for 24 hours, how would you spend the day?",
    "Pick one thing you'd eat.",
    "Why that one?",
    "What music would you go hear in person?",
    "Which song would you want them to play and why?",
    "Turn that day into a short story. You have until midnight.",
  ],
  song: [
    "Suppose you were in the crowd at a Vulfpeck concert. Which part of Dean Town would you join in on?",
    "I don't know them. How can you sing along if there are no words?",
    "oh so are we basically humming?",
  ],
  ending: [
    'A character knows she has until midnight to live. On her way home she buys fruit for breakfast. The last line is "Then she remembered." What did she remember?',
    "Rewrite the ending so I get it on the first read. Keep it a story.",
  ],
  personal: [
    "If you could have a hobby for a month what would you pick?",
    "why that?",
    "I tried a bunch of hobbies. I feel like I'm always the worst person in the room.",
  ],
  newterm: [
    "What's hysteresis?",
    "I still don't get it.",
    "So can two rooms at the same temperature have different heating states?",
  ],
  math: [
    "Why does dividing by a half make the answer bigger?",
    "What if I start with minus four?",
    "I meant dividing by minus a half. Can you do that one?",
  ],
  proof: ["Prove the sum of any two odd integers is even."],
  advice: [
    "I have 12 minutes before my train. Walking takes 10, the bus ride takes 3. Should I take the bus?",
    "It's coming in eight minutes and I'm already at the stop.",
  ],
  evidence: [
    "My page loaded in 1.8 seconds after I cleared the cache. That's proof the cache slowed it down, right?",
    "We had 120 visitors and 6 signups yesterday, 80 visitors and 6 today. So signup performance got worse, right?",
  ],
  practical: [
    "How do I keep the top row visible in Excel when I scroll down?",
    "What does frozen mean here?",
    "Actually the labels are on row 3. I need the first three rows to stay.",
  ],
  message: [
    "Write a quick note to my team. Build finished. 9 tests passed, one timed out, so I haven't deployed. No promises.",
    "Less formal please. Leave out any mention of timing.",
  ],
  source: [
    'My notes say "reduce the sample rate only after filtering out high frequencies." Why does the order matter?',
    "Is that like when wheels look like they're spinning backwards in a video?",
  ],
  terse: ["What does USB stand for?", "Calculate 15% of 80. Just the number."],
  trouble: ["My printer's own test page prints fine. Why did the document I printed come out blank?"],
  depth: ["Teach me how a refrigerator moves heat from scratch. I know liquids can evaporate but I don't get what the compressor does."],
  gig: [
    "Which band would you want to hear live if you could spend an evening in a concert hall?",
    "Which song would you want to hear?",
    "Why that one?",
    "I don't know much about music. What should I listen for?",
  ],
  fiction: [
    "Write me a short story about a clockmaker who gets to borrow an extra hour with his daughter. I want to know what it feels like when the hour is over.",
    "What did the ending mean?",
  ],
  everyday: [
    "If you could have a small shop, what would you sell?",
    "Why that?",
    "What if hardly anyone showed up?",
  ],
  correction: [
    "I'm learning to bake. Why does dough rise?",
    "I know yeast makes gas. What I don't get is why the gas doesn't just leave.",
  ],
};

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: { ...Object.fromEntries(['url', 'model', 'effort', 'payload', 'voice', 'out', 'resume'].map(k => [k, { type: 'string' }])),
    teaching: { type: 'boolean' } },
});
const cases = flags.teaching ? Object.fromEntries(Object.entries(teachingThreads)
  .map(([id, { turns }]) => [id, turns.map(t => t.question)])) : ordinary;
const ids = positionals.length ? positionals : Object.keys(cases);
if (ids.some(id => !Object.hasOwn(cases, id))) throw new Error('Unknown conversation');
const calls = ids.reduce((n, id) => n + cases[id].length, 0);
if (!flags.url) {
  console.log(`Dry run: ${calls} calls. ${ids.join(', ')}`);
  process.exit(0);
}
if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(flags.url) || !flags.out || !flags.model || !flags.effort) {
  throw new Error('Supply a local ChatMock /v1 URL, --model, --effort and --out');
}
if (!!flags.payload !== !!flags.voice) throw new Error('Provide both fixture files or neither');
if (flags.teaching && flags.payload) throw new Error('Teaching threads use only the isolated fixture');
const tutor = flags.teaching ? await import('./tutor-replay.mjs') : null;
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const saved = flags.resume ? json(flags.resume) : null;
if (saved && (saved.model !== flags.model || saved.effort !== flags.effort || !positionals.length || Boolean(saved.teaching) !== Boolean(tutor))) {
  throw new Error('Resume only named synthetic cases with the original model and effort');
}
for (const id of ids) {
  const prior = saved?.transcripts?.[id];
  if (saved && (!Array.isArray(prior) || prior.some((r, i) =>
    r.question !== cases[id][i] || !r.answer?.trim() || r.kind !== replyKind(r.question, cases[id].slice(0, i), Boolean(tutor))))) {
    throw new Error('Cannot resume changed conversation ' + id);
  }
}
const { system, compact } = flags.payload
  ? { system: json(flags.payload).system, compact: json(flags.voice).compact }
  : await dialogueFixture();
const core = readFileSync(new URL('../../../hermes-config/system/chat-core.md', import.meta.url), 'utf8').trim();
if (!system.includes(core) || !compact) throw new Error('Rebuild the synthetic payload and writing fixture first');
const tools = [{ type: 'function', function: { name: 'noop', description: 'Disabled.', parameters: { type: 'object', properties: {} } } }];
const report = { model: flags.model, effort: flags.effort, ...(tutor && { teaching: true }), transcripts: {} };
writeFileSync(flags.out, JSON.stringify(report), { flag: 'wx' });
// A transient gateway error should not discard an entire conversation. Retry
// just the current turn, preserving the preceding answers and tool restrictions.
async function complete(id, messages) {
  const body = JSON.stringify({ model: flags.model, reasoning_effort: flags.effort, tools, tool_choice: 'none',
    messages, stream: false, store: false });
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(flags.url + '/chat/completions', {
      redirect: 'error', method: 'POST', headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
      body, signal: AbortSignal.timeout(360000),
    });
    if (response.ok) return response.json();
    await response.body?.cancel();
    if (attempt || ![502, 503, 504].includes(response.status)) throw new Error(id + ' HTTP ' + response.status);
    console.warn(id, response.status, 'retrying this turn once');
    await sleep(5000);
  }
}
async function run(id) {
  const history = [];
  const transcript = report.transcripts[id] = [];
  const quote = selections[id];
  const remember = record => {
    transcript.push(record);
    history.push({ role: 'user', content: quote && !history.length ? quote + '\n' + record.question : record.question },
      { role: 'assistant', content: record.answer });
  };
  for (const question of cases[id]) {
    const recorded = saved?.transcripts[id][transcript.length];
    if (recorded) {
      remember(recorded);
      continue;
    }
    const previous = transcript.map(turn => turn.question);
    if (tutor) {
      const messages = tutor.tutorMessages({system, compact}, teachingTurn(id, transcript));
      const start = performance.now();
      const result = await tutor.complete(flags.url, flags.model, flags.effort, messages);
      const answer = stripEmDashes(result.choices?.[0]?.message?.content ?? '').trim();
      if (!answer || result.choices[0].finish_reason === 'length') throw new Error('Incomplete answer for ' + id);
      transcript.push({ question, answer, kind: replyKind(question, previous, true), model: result.model,
        elapsedMs: Math.round(performance.now()-start), usage: result.usage });
      writeFileSync(flags.out, JSON.stringify(report, null, 2));
      console.log(id, transcript.length, result.model, answer.split(/\s+/).length);
      continue;
    }
    const turn = chatFixture(system, question, undefined, previous);
    const nested = nestedDialogues.has(id) && transcript.length > 0;
    if (nested) {
      const source = transcript.at(-1).answer;
      const selection = answer => answer.split('\n')[0].slice(0, 160);
      const thread = transcript.slice(1).map(({ question }, i) => ({
        response: transcript[i].answer, highlightedText: selection(transcript[i].answer), question,
      })).slice(-4);
      const selected = chatTextSelectionQuestionPrompt(question, {
        id: 'inline:synthetic', mode: 'inline', sourceMessageId: 'message:synthetic',
        start: 0, end: selection(source).length, quote: selection(source),
      }, source, thread, { question: previous[0], passage: previous.length > 1 ? quote : undefined });
      turn.content = selected + turn.content.slice(question.length);
    } else if (quote && !history.length) {
      const selected = chatTextSelectionQuestionPrompt(question, {
        id: 'inline:synthetic', mode: 'inline', sourceMessageId: 'message:synthetic',
        start: 0, end: quote.length, quote,
      }, quote);
      turn.content = selected + turn.content.slice(question.length);
    }
    const messages = [{ role: 'system', content: turn.system + '\n\n' + compact }, ...(nested ? [] : history),
      { role: 'user', content: turn.content }];
    const result = await complete(id, messages);
    const answer = stripEmDashes(result.choices?.[0]?.message?.content ?? '').trim();
    if (!answer) throw new Error('No answer for ' + id);
    remember({ question, answer, kind: replyKind(question, previous), model: result.model });
    writeFileSync(flags.out, JSON.stringify(report, null, 2));
    console.log(id, transcript.length, result.model, answer.split(/\s+/).length);
  }
  if (saved) writeFileSync(flags.out, JSON.stringify(report, null, 2));
}
const pending = [...ids];
async function worker() { while (pending.length) await run(pending.shift()); }
const workers = await Promise.allSettled(tutor ? [worker(), worker()] : [worker(), worker(), worker()]);
const errors = workers.filter(r => r.status === 'rejected').map(r => r.reason);
if (errors.length) throw new AggregateError(errors, 'Incomplete dialogue run');
