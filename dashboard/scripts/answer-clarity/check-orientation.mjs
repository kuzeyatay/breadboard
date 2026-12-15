// Offline comparison of complete, matched synthetic dialogues. Numerical and
// format checks can catch regressions. Read the answers to judge comprehension.
import { readFileSync } from 'node:fs';
import { getEncoding } from 'js-tiktoken';
import { valuesIn } from './check-technical.mjs';
import { orientationDialogues } from './orientation-dialogues.mjs';

export function checkOrientation(id, turns) {
  const expected = orientationDialogues[id];
  if (!expected || turns.length !== expected.length ||
    expected.some((question, i) => turns[i]?.question !== question || !turns[i].answer?.trim())) {
    throw new Error('Missing or changed dialogue ' + id);
  }
  const flags = [];
  const last = turns.at(-1).answer;
  if (id === 'coefficients') {
    const volts = valuesIn(turns[2].answer, 'V');
    const afterTwoMs = (-60 + 20 * Math.exp(-1)) / 1000;
    if (!volts.some(v => Math.abs(v - afterTwoMs) < 0.0001)) flags.push('check voltage at 2 ms');
  }
  if (id === 'clubFees' && last.trim() !== '11') flags.push('cost or number-only format');
  if (id === 'instruments' && !(/sax/i.test(last) && /piano/i.test(last))) flags.push('check which pair the map kept');
  if (id === 'channelThread' && !['m','h','n'].every(letter => new RegExp('\\b' + letter + '\\b').test(last)))
    flags.push('check all three variables');
  if ((id === 'state' || id === 'channelThread') && /^\W*yes\b/i.test(turns[0].answer))
    flags.push('check scope of opening agreement');
  return flags;
}

if (import.meta.main) {
  const encoder = getEncoding('o200k_base');
  const size = turns => turns.reduce((n, t) => n + encoder.encode(t.answer).length, 0);
  const [base, ...replays] = process.argv.slice(2).map(file => JSON.parse(readFileSync(file, 'utf8')));
  if (!base || !replays.length) throw new Error('Supply a baseline and one or more replay files');
  const seen = new Set();
  let count = 0, before = 0, after = 0;
  for (const replay of replays) {
    if (replay.model !== base.model || replay.effort !== base.effort) throw new Error('Different model or effort');
    for (const [id, turns] of Object.entries(replay.transcripts)) {
      if (seen.has(id)) throw new Error('Duplicate replay ' + id);
      seen.add(id);
      console.log(id, turns.length, 'replies,', size(turns), 'visible tokens. Review', checkOrientation(id, turns));
      const old = base.transcripts[id];
      if (!old) continue;
      console.log('  baseline', size(old), 'visible tokens. Review', checkOrientation(id, old));
      count += old.length;
      before += size(old);
      after += size(turns);
    }
  }
  if (!count || Object.keys(base.transcripts).some(id => !seen.has(id))) throw new Error('Missing baseline cases');
  console.log({ matchedReplies: count, before, after });
}
