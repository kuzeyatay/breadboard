// Offline triage only. The reader still judges whether the math actually
// supports the answer. Never send these reference values to the model.
import { readFileSync } from 'node:fs';
import { technicalDialogues } from './technical-dialogues.mjs';

const elementaryCharge = 1.602176634e-19;
const pump = 500 / 1e-3 * elementaryCharge;
const gapAfterTau = Math.exp(-1);
const gain = a => a / (1 + a * 0.1);
const precision = p => 0.9 * p / (0.9 * p + 0.05 * (1 - p));
const refs = {
  // [one-based turn, expected number, unit]
  charging: [[3, 5 / (2000 * 100e-6), 'V/s'], [5, 5 * (1 - gapAfterTau), 'V'],
    [6, 5 - 3 * gapAfterTau, 'V'], [7, 5, 'V']],
  membrane: [[3, pump, 'A'], [4, -pump, 'A']],
  excerpt: [[4, 2e-9 * 0.08, 'A'], [4, -(2e-9 * 0.08) / 20e-12, 'V/s'],
    [5, -0.08 * (1 - gapAfterTau), 'V'], [6, -0.08, 'V']],
  classifier: [[4, (3 * 3 + 4 * 2 - 10) / 5, ''], [7, 14 / 10, '']],
  inferenceChain: [[2, precision(0.01) * 100, '%'], [5, precision(0.1) * 100, '%'],
    [6, 100 * 0.05 / (0.9 + 0.05), '%']],
  feedbackLoop: [[3, gain(1000), ''], [4, gain(500), ''],
    [4, 100 * (1 - gain(500) / gain(1000)), '%']],
  motion: [[4, 4 ** 2 / 8, 'm/s²'], [5, 8 ** 2 / 16, 'm/s²']],
  dutchMath: [[2, 600 * 330 / (330 - 30), 'Hz'], [4, 600 * 330 / (330 + 30), 'Hz']],
};

function plain(text) {
  return text.replaceAll('−', '-').replaceAll('**', '').replace(/\\(?:mathrm|text|operatorname|rm|left|right)\b/g, '')
    .replace(/\\(?:,|;|!|:| |quad|qquad)/g, ' ').replace(/\\[()[\]]/g, '')
    .replace(/\\(?:times|cdot)|×/g, '×').replace(/\\%/g, '%').replace(/[{}]/g, '')
    .replace(/(\d)\s*×\s*10\^\s*([+-]?\d+)/g, '$1e$2')
    .replace(/(\d),(\d)/g, '$1.$2').replace(/m\s*\/\s*s\^?2/g, 'm/s²')
    .replace(/mV\s+per\s+millisecond/g, 'mV/ms').replace(/V\s+per\s+second/g, 'V/s');
}

const scale = { V: 1, mV: 1e-3, A: 1, pA: 1e-12, fA: 1e-15, nA: 1e-9, 'mV/ms': 1, 'V/s': 1, 'm/s²': 1, '%': 1, Hz: 1 };
const aliases = { V: ['V', 'mV'], A: ['A', 'pA', 'fA', 'nA'], 'V/s': ['mV/ms', 'V/s'] };
const number = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/g;

export function valuesIn(text, unit) {
  const result = [];
  const s = plain(text);
  for (const match of s.matchAll(number)) {
    const tail = s.slice(match.index + match[0].length).trimStart();
    const suffix = tail.match(/^(mV\/ms|V\/s|m\/s²|%|Hz|[pfn]?A|m?V)(?![\p{L}/])/u)?.[0];
    if (unit ? (aliases[unit] ?? [unit]).includes(suffix) : !suffix) {
      result.push(Number(match[0]) * (scale[suffix] ?? 1));
    }
  }
  return result;
}

export function checkTranscript(id, turns) {
  const questions = technicalDialogues[id];
  if (!questions || turns.length !== questions.length ||
    turns.some((t, i) => t.question !== questions[i] || !t.answer?.trim())) {
    throw new Error('Incomplete or changed conversation ' + id);
  }
  return (refs[id] ?? []).map(([turn, expected, unit]) => {
    const values = valuesIn(turns[turn - 1].answer, unit);
    // A negative relative change and the positive size of the drop are equivalent.
    const close = n => Math.abs((id === 'feedbackLoop' && unit === '%' ? Math.abs(n) : n) - expected) <= Math.abs(expected) * 0.005;
    const ok = values.some(close) && (id !== 'membrane' || values.every(v => close(Math.sign(expected) * Math.abs(v))));
    return { id, turn, unit, expected, values, ok };
  });
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  const all = files.includes('--all');
  const cases = new Set();
  let turns = 0, checks = 0, flagged = 0;
  for (const file of files.filter(f => f !== '--all')) {
    const { transcripts } = JSON.parse(readFileSync(file, 'utf8'));
    for (const [id, conversation] of Object.entries(transcripts)) {
      if (cases.has(id)) throw new Error('Duplicate conversation ' + id);
      cases.add(id);
      turns += conversation.length;
      for (const result of checkTranscript(id, conversation)) {
        checks++;
        if (!result.ok) {
          flagged++;
          console.log('Review', result);
        }
      }
    }
  }
  const missing = Object.keys(technicalDialogues).filter(k => !cases.has(k));
  if (!cases.size || (all && missing.length)) throw new Error('Missing conversations ' + missing.join(', '));
  console.log({ conversations: cases.size, turns, checks, flagged });
  if (flagged) process.exitCode = 1;
}
