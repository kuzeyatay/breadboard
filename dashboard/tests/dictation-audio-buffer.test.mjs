import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import vm from 'node:vm';

const bundle = await build({ entryPoints: ['src/lib/speech/dictation-worklet.ts'], bundle: true, write: false, format: 'esm' });
const { DICTATION_WORKLET_SOURCE } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const { DictationAudioQueue, Processor } = vm.runInNewContext(DICTATION_WORKLET_SOURCE + ';({DictationAudioQueue,Processor:BreadboardDictationBuffer})', {
  Float32Array, sampleRate: 10, registerProcessor() {}, AudioWorkletProcessor: class { port = { postMessage: () => {} }; },
});

test('a stuck audio worklet releases the recording fallback and never holds a later session open', async t => {
  const result = await build({ entryPoints: ['src/lib/speech/dictation-audio-buffer.ts'], bundle: true, write: false, format: 'cjs' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let closed = 0, stopped = 0;
  const fixture = { exports: {} };
  class AudioContext {
    audioWorklet = { addModule: () => new Promise(() => {}) };
    async resume() {}
    createMediaStreamSource() { return { disconnect() {} }; }
    createMediaStreamDestination() { return { stream: { getTracks: () => [{ stop: () => stopped++ }] } }; }
    createGain() { return { gain: { value: 0 }, disconnect() {} }; }
    async close() { closed++; }
  }
  vm.runInNewContext(result.outputFiles[0].text, { module: fixture, AudioContext, Blob, URL, DOMException, performance, setTimeout, clearTimeout });
  const first = fixture.exports.bufferDictationAudio({});
  const timeout = assert.rejects(first.ready, /did not initialize/);
  t.mock.timers.tick(3000);
  await timeout;
  first.close();
  const second = fixture.exports.bufferDictationAudio({});
  second.close();
  await assert.rejects(second.ready, { name: 'AbortError' });
  assert.equal(closed, 2);
  assert.equal(stopped, 2);
});

test('PCM captured before connection is preserved in order across callback sizes', () => {
  const queue = new DictationAudioQueue();
  const first = Float32Array.from([1, 2, 3]); queue.push(first); first.fill(0);
  queue.push(Float32Array.from([4, 5]));
  const frame = new Float32Array(4);
  assert.equal(queue.read(frame), 4); assert.deepEqual([...frame], [1, 2, 3, 4]);
  queue.push(Float32Array.from([6, 7]));
  assert.equal(queue.read(frame), 3); assert.deepEqual([...frame], [5, 6, 7, 0]);
  assert.equal(queue.length, 0); assert.equal(queue.read(frame), 0); assert.deepEqual([...frame], [0, 0, 0, 0]);
});

test('a long hold compacts consumed chunks and cancellation discards remaining audio', () => {
  const queue = new DictationAudioQueue(); const frame = new Float32Array(13); const observed = [];
  for (let i = 1; i <= 300; i++) queue.push(Float32Array.of(i));
  while (queue.length) observed.push(...frame.subarray(0, queue.read(frame)));
  assert.deepEqual(observed, Array.from({ length: 300 }, (_, i) => i + 1));
  queue.push(Float32Array.of(301)); queue.clear();
  assert.equal(queue.read(frame), 0); assert.equal(queue.length, 0);
});

test('audio thread retains startup speech, stops capture on release and drains the tail once', () => {
  const p = new Processor(), out = new Float32Array(4), events = [];
  p.port.postMessage = value => events.push(value);
  p.process([[Float32Array.of(1,2,3)]], [[out]]); assert.deepEqual([...out], [0,0,0,0]);
  p.port.onmessage({ data: 'start' }); p.process([[Float32Array.of(4,5)]], [[out]]);
  assert.deepEqual([...out], [1,2,3,4]);
  p.port.onmessage({ data: 'stop' }); p.port.onmessage({ data: 'finish' });
  p.process([[Float32Array.of(99,99)]], [[out]]); assert.deepEqual([...out], [5,0,0,0]);
  p.process([[]], [[out]]); p.process([[]], [[out]]); assert.deepEqual(events.map(event => event.type), ['drained']);
});

test('waiting silently for connection does not put seconds of silence ahead of the first words', () => {
  const p = new Processor(), out = new Float32Array(1);
  for (let i = 0; i < 100; i++) p.process([[Float32Array.of(0)]], [[out]]);
  p.port.onmessage({ data: 'start' });
  const heard = [];
  for (let i = 0; i < 8; i++) { p.process([[Float32Array.of(i + 1)]], [[out]]); heard.push(out[0]); }
  assert.ok(heard.indexOf(1) >= 0 && heard.indexOf(1) <= 2, 'the first word should follow at most 200ms of pre-roll, not the entire connection wait');
});

function processorAt(sampleRate) {
  const Processor = vm.runInNewContext(DICTATION_WORKLET_SOURCE + ';BreadboardDictationBuffer', {
    Float32Array, sampleRate, registerProcessor() {}, AudioWorkletProcessor: class { port = { postMessage() {} }; },
  });
  return new Processor();
}

test('with no connection backlog the live path passes samples through unchanged', () => {
  const processor = processorAt(48000);
  processor.port.onmessage({ data: 'start' });
  const input = Float32Array.from({ length: 128 }, (_, i) => Math.sin(i / 13));
  const output = new Float32Array(128);
  for (let i = 0; i < 80; i++) {
    processor.process([[input]], [[output]]);
    assert.deepEqual(output, input);
  }
});

test('a short hold catches up after a slow connection and retains each speech segment', t => {
  const rate = 48000, events = [], heard = [];
  const processor = processorAt(rate);
  processor.port.postMessage = value => events.push(value);
  const input = new Float32Array(128), output = new Float32Array(128);
  let crossings = 0, samples = 0, previous = 0;
  const observe = () => {
    for (const value of output) {
      if (previous < 0 && value >= 0) crossings++;
      previous = value;
      if (++samples === rate / 10) {
        const frequency = 10 * crossings;
        if (frequency && heard.at(-1) !== frequency && [110, 200, 320, 440].includes(frequency)) heard.push(frequency);
        samples = crossings = 0;
      }
    }
  };
  for (let i = 0; i < rate * 6.5; i += input.length) {
    if (!processor.started && i >= rate * 2.75) processor.port.onmessage({ data: 'start' });
    const frequency = i < rate * 1.4 ? 110 : i < rate * 3 ? 200 : i < rate * 6 ? 320 : 440;
    for (let n = 0; n < input.length; n++) input[n] = Math.sin(2 * Math.PI * frequency * (i + n) / rate);
    processor.process([[input]], [[output]]);
    if (processor.started) observe();
  }
  processor.port.onmessage({ data: 'stop' });
  processor.port.onmessage({ data: 'finish' });
  let drained = 0;
  while (!events.length && drained < rate * 4) {
    processor.process([[]], [[output]]);
    observe();
    drained += output.length;
  }
  assert.deepEqual(heard, [110, 200, 320, 440]);
  assert.equal(events.length, 1);
  t.diagnostic('6.5 s of speech, 2.75 s to connect, release to drain ' + Math.round(1000 * drained / rate) + ' ms');
  assert.ok(drained < rate * 1.1);
});

test('a four-second connection wait catches up during a long hold without changing pitch or losing the tail', t => {
  for (const rate of [16000, 44100, 48000]) {
    const processor = processorAt(rate), events = [];
    processor.port.postMessage = value => events.push(value);
    const output = new Float32Array(128), input = new Float32Array(128);
    let active = false, previous = 0, crossings = 0, samples = 0, lastSound = 0;
    for (let i = 0; i < rate * 25; i += input.length) {
      if (!active && i >= rate * 4) {
        active = true;
        processor.port.onmessage({ data: 'start' });
      }
      for (let n = 0; n < input.length; n++) input[n] = Math.sin(2 * Math.PI * 200 * (i + n) / rate);
      processor.process([[input]], [[output]]);
      if (!active) { assert.ok(output.every(x => x === 0)); continue; }
      for (const value of output) {
        if (previous < 0 && value >= 0) crossings++;
        previous = value; samples++;
      }
    }
    assert.ok(Math.abs(crossings * rate / samples - 200) < 1, 'a 200 Hz voice retains its pitch');
    processor.port.onmessage({ data: 'stop' });
    processor.port.onmessage({ data: 'finish' });
    let drained = 0;
    while (!events.length && drained < rate * 5) {
      processor.process([[]], [[output]]);
      drained += output.length;
      if (output.some(x => Math.abs(x) > 0.1)) lastSound = drained;
    }
    assert.deepEqual(events.map(event => event.type), ['drained']);
    assert.ok(Math.abs(events[0].trailingMs - 1000 * (drained - lastSound) / rate) < 10);
    assert.ok(lastSound > 0, 'last input is still audible after release');
    assert.ok(drained - lastSound >= rate * 0.07, 'flush silence follows the last input');
    t.diagnostic(`${rate} Hz, 4000 ms startup, release to drain ${Math.round(1000 * drained / rate)} ms`);
    assert.ok(drained < rate * 0.24);
  }
});
