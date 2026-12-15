import test from 'node:test';
import assert from 'node:assert/strict';
import { valuesIn, checkTranscript } from '../scripts/answer-clarity/check-technical.mjs';
import { technicalDialogues } from '../scripts/answer-clarity/technical-dialogues.mjs';
import { orientationDialogues } from '../scripts/answer-clarity/orientation-dialogues.mjs';
import { checkOrientation } from '../scripts/answer-clarity/check-orientation.mjs';

const turns = technicalDialogues.membrane.map(question => ({ question, answer: 'No numbers needed' }));
function currents(first, next) {
  const sample = structuredClone(turns);
  sample[2].answer = first;
  sample[3].answer = next;
  return checkTranscript('membrane', sample).map(result => result.ok);
}

test('review compares the actual current in each turn including scale and sign', () => {
  assert.deepEqual(currents(String.raw`\(8.01\times10^{-14}\,\mathrm{A}\)`, '−80 fA'), [true, true]);
  assert.deepEqual(currents('+0.080 pA', '−0.08 pA'), [true, true]);
  assert.deepEqual(currents('+0.080 fA', '−0.080 fA'), [false, false]);
  assert.deepEqual(currents('+80 fA and 0.080 fA', '80 fA'), [false, false]);
});

test('review preserves units and handles decimal commas, exponents and TeX', () => {
  assert.deepEqual(valuesIn(String.raw`2\,\mathrm{m/s^2}, then 4 m/s²`, 'm/s²'), [2, 4]);
  assert.deepEqual(valuesIn('0.2 s, −50,6 mV, −8 mV/ms', 'V'), [-50.6 * 1e-3]);
  assert.deepEqual(valuesIn('25 mV per millisecond, 25 V/s', 'V/s'), [25, 25]);
  assert.deepEqual(valuesIn('600 Hz, 0.090 pA', 'Hz'), [600]);
});

test('incomplete or changed questions cannot pass as a completed conversation', () => {
  assert.throws(() => checkTranscript('membrane', turns.slice(0, -1)));
  assert.throws(() => checkTranscript('membrane', turns.toReversed()));
  assert.throws(() => checkTranscript('membrane', turns.with(0, { ...turns[0], answer: '' })));
});

test('orientation review requires the entire conversation and checks units, the chosen pair and the terse control', () => {
  const make = (id, answer) => orientationDialogues[id].map(question => ({ question, answer }));
  assert.throws(() => checkOrientation('coefficients', make('coefficients', '-52.64 mV').slice(1)));
  assert.deepEqual(checkOrientation('coefficients', make('coefficients', '-52.64 mV')), []);
  assert.equal(checkOrientation('coefficients', make('coefficients', '-52.64 V')).length, 1);
  assert.equal(checkOrientation('instruments', make('instruments', 'saxophone and trumpet')).length, 1);
  assert.deepEqual(checkOrientation('instruments', make('instruments', 'piano and saxophone')), []);
  assert.equal(checkOrientation('clubFees', make('clubFees', '11 dollars')).length, 1);
  assert.deepEqual(checkOrientation('clubFees', make('clubFees', '11')), []);
});
