import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Real Web Audio, MediaRecorder, worklet, Opus, ICE and ordered data channel.
// Only the shortcut bridge, mic source and remote recognition are simulated.
// The peer recognizes three frequency markers, so dropping audio cannot pass
// this test by merely returning the expected transcript from the HTTP stub.
function installLoopback() {
  const events = window.events = [], requests = window.requests = [], heard = window.heard = [];
  window.replayed = [];
  window.disconnect = () => channel.close();
  window.breadboardDictation = {
    ready: async () => true,
    onCommand: callback => { window.command = callback; return () => {}; },
    report: notice => events.push({ ...notice, at: performance.now() }),
  };
  const Peer = window.RTCPeerConnection;
  let client, remote, channel;
  window.stats = async () => {
    const report = async peer => peer && [...(await peer.getStats()).values()]
      .filter(s => ['media-source','inbound-rtp','outbound-rtp'].includes(s.type))
      .map(s => [s.type,s.totalAudioEnergy,s.totalSamplesDuration,s.packetsReceived,s.packetsSent]);
    return { client: await report(client), remote: await report(remote), audio: audio.state, max: window.max };
  };
  const iceReady = peer => new Promise(resolve => {
    const ready = () => {
      if (peer.iceGatheringState === 'complete') {
        peer.removeEventListener('icegatheringstatechange', ready);
        resolve();
      }
    };
    peer.addEventListener('icegatheringstatechange', ready);
    ready();
  });
  window.RTCPeerConnection = class extends Peer {
    constructor() { super(); window.clientPeer = this; }
  };
  const audio = new AudioContext();
  window.tracks = [];
  navigator.mediaDevices.getUserMedia = async () => {
    if (window.delayMicrophone) await new Promise(resolve => { window.grant = resolve; });
    const mic = audio.createMediaStreamDestination();
    window.tracks.push(...mic.stream.getTracks());
    window.tone = (frequency, seconds) => {
      const oscillator = audio.createOscillator(), gain = audio.createGain();
      oscillator.frequency.value = frequency;
      gain.gain.value = 0.25;
      oscillator.connect(gain).connect(mic);
      oscillator.start();
      oscillator.stop(audio.currentTime + seconds);
    };
    return mic.stream;
  };
  function receive(track, observed) {
    // Chromium only pulls the remote jitter buffer during active playout.
    const player = new Audio();
    player.volume = 0;
    player.srcObject = new MediaStream([track]);
    document.body.append(player);
    void player.play();
    const source = audio.createMediaStreamSource(player.srcObject);
    const detector = audio.createAnalyser();
    detector.fftSize = 2048;
    detector.smoothingTimeConstant = 0;
    const sink = audio.createGain();
    sink.gain.value = 0;
    detector.connect(sink).connect(audio.destination);
    const spectrum = new Float32Array(detector.frequencyBinCount);
    source.connect(detector);
    const markers = [440, 660, 880];
    const words = ['Please send message', ' details', ' tomorrow.'];
    const interval = setInterval(() => {
      if (track.readyState === 'ended') { clearInterval(interval); return; }
      detector.getFloatFrequencyData(spectrum);
      const peak = Math.max(...spectrum);
      const hz = spectrum.indexOf(peak) * audio.sampleRate / detector.fftSize;
      if (!window.max || peak > window.max.peak) window.max = { hz, peak };
      const i = markers.findIndex(f => Math.abs(f - hz) < 40);
      if (peak < -48 || i < 0 || observed.includes(markers[i]) || channel?.readyState !== 'open') return;
      observed.push(markers[i]);
      const current = channel;
      const recognize = () => {
        if (current.readyState !== 'open') return;
        current.send(JSON.stringify({ type: 'input_transcript.added', start_ms: 500 * i, end_ms: 500 * (i + 1),
          item: { id: String(i), text: words[i] } }));
        if (i > 0) current.send(JSON.stringify({ type: 'turn.done',
          turn: { id: 'turn-' + i, role: 'user', start_ms: i === 1 ? 0 : 1000, end_ms: 500 * (i + 1),
            transcript: i === 1 ? words[0] + words[1] : words[2].trim() } }));
      };
      // The old final is still authoritative at key-up. No event announcing
      // the new sentence arrives until the last marker has crossed the wire.
      if (i === 2) { clearInterval(interval); setTimeout(recognize, 800); }
      else recognize();
    }, 20);
  }
  window.fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
    if (url === '/api/speech/settings') return Response.json({ userId: '1',
      settings: { enabled: true, speechProvider: 'chatgpt', openaiVoice: 'sol' } });
    if (url === '/api/speech/prepare') return Response.json({ ready: true });
    if (url === '/api/speech/subscription' && init.method === 'POST') {
      if (window.rejectSignIn) return Response.json({ error: 'Reconnect your OpenAI account in Breadboard Accounts, then try voice again.' }, { status: 401 });
      client = window.clientPeer;
      // Hold the answer until well after the first two tones.
      await new Promise(resolve => setTimeout(resolve, 1600));
      if (client.connectionState !== 'closed') {
        await iceReady(client);
        remote = new Peer();
        const observed = JSON.parse(init.body).mode === 'transcribe' ? window.replayed : heard;
        remote.ontrack = event => receive(event.track, observed);
        remote.ondatachannel = event => {
          channel = event.channel;
          const ready = () => channel.send(JSON.stringify({ type: 'session.started',
            session: { audio: { output: { voice: 'sol' } } } }));
          if (channel.readyState === 'open') ready();
          else channel.onopen = ready;
        };
        await remote.setRemoteDescription(client.localDescription);
        await remote.setLocalDescription(await remote.createAnswer());
        await iceReady(remote);
      }
      return Response.json({ id: 'loopback', voice: 'sol' });
    }
    if (url === '/api/speech/subscription/loopback?cursor=0') {
      return Response.json({ cursor: 1, events: [{ type: 'sdp', sdp: remote.localDescription.sdp }] });
    }
    if (url === '/api/speech/subscription/loopback?cursor=1') {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }
    if (url === '/api/speech/subscription/loopback' && init.method === 'DELETE') {
      remote?.close();
      return Response.json({ ok: true });
    }
    throw Error('Unexpected dictation request ' + url);
  };
}

const soakMs = process.env.BREADBOARD_DICTATION_SOAK === '1' ? 125_000 : 0;
test('system hold carries early and late audio over delayed WebRTC and closes the session on release', { timeout: 45_000 + soakMs }, async t => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import Dictation from './src/app/dictation/page';
      createRoot(document.getElementById('root')).render(<Dictation/>);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
  });
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0].text); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end('<div id="root"></div><script src="/app.js"></script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => { await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  browser = await chromium.launch({ headless: true, channel: 'msedge', args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(installLoopback);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const summary = () => page.evaluate(() => ({
    events: window.events, heard: window.heard, replayed: window.replayed, tracks: window.tracks.map(track => track.readyState),
    requests: window.requests.map(({ url, method, body }) => ({ url, method, dictation: body?.dictation, mode: body?.mode })),
  }));
  try {
    await page.waitForFunction(() => window.requests.some(r => r.url === '/api/speech/prepare' && r.body.dictation));
    assert.deepEqual((await summary()).tracks, []);
    const start = await page.evaluate(() => { window.command({ type: 'start', id: 1 }); return performance.now(); });
    await page.waitForFunction(() => window.events.some(e => e.message === 'capture-ready'));
    await page.waitForSelector('[data-recording="true"]');
    await page.evaluate(() => window.tone(440, 0.32));
    await page.waitForTimeout(600);
    await page.evaluate(() => window.tone(660, 0.32));
    await page.waitForFunction(() => window.heard.length >= 2, null, { timeout: 12_000 });
    if (soakMs) {
      await page.evaluate(ms => window.tone(220, ms / 1000), soakMs);
      await page.waitForTimeout(soakMs);
    }
    assert.equal((await summary()).events.some(e => ['finish', 'result', 'error'].includes(e.type)), false);
    await page.evaluate(() => window.tone(880, 0.32));
    await page.waitForTimeout(350);
    await page.evaluate(() => window.command({ type: 'stop', id: 1 }));
    assert.deepEqual((await summary()).tracks, ['ended']);
    await page.waitForFunction(() => window.events.some(e => e.type === 'result' || e.type === 'error'), null, { timeout: 10_000 });
    await page.waitForFunction(() => window.requests.some(r => r.method === 'DELETE'));
    const { events, heard, requests } = await summary();
    const stage = name => events.find(e => e.message === name).at;
    const result = events.filter(e => e.type === 'result');
    assert.deepEqual(heard, [440, 660, 880]);
    assert.deepEqual(result.map(e => [e.text, e.submit]), [['Please send message details tomorrow.', false]]);
    assert.equal(events.some(e => e.type === 'finish' || e.message === 'fallback-started'), false);
    assert.ok(stage('provider-ready') - stage('capture-started') >= 1400);
    assert.ok(stage('capture-started') - start < 500);
    assert.deepEqual(requests.filter(r => r.url === '/api/speech/subscription').map(r => [r.mode, r.dictation]), [['conversation', true]]);
    assert.equal(requests.filter(r => r.method === 'DELETE').length, 1);
    t.diagnostic('Synthetic capture ' + Math.round(stage('capture-started') - start) + ' ms, delayed peer ready ' +
      Math.round(stage('provider-ready') - start) + ' ms, release to text ' + Math.round(result[0].at - stage('keys-released')) + ' ms');
    // Escape while a new allocation is pending must close its late ID too.
    await page.evaluate(() => window.command({ type: 'start', id: 2 }));
    await page.waitForFunction(() => window.requests.filter(r => r.url === '/api/speech/subscription').length === 2);
    await page.evaluate(() => window.command({ type: 'cancel', id: 2 }));
    await page.waitForFunction(() => window.requests.filter(r => r.method === 'DELETE').length === 2);
    const cancelled = await summary();
    assert.deepEqual(cancelled.tracks, ['ended', 'ended']);
    assert.equal(cancelled.events.some(e => e.id === 2 && e.type !== 'diagnostic'), false);

    // Drop the transport after the first words. Record two more markers
    // while offline, then verify all three through the real backup stream.
    await page.evaluate(() => { window.heard.length = 0; window.command({ type: 'start', id: 3 }); });
    await page.waitForFunction(() => window.events.some(e => e.id === 3 && e.message === 'capture-ready'));
    await page.evaluate(() => window.tone(440, 0.35));
    await page.waitForFunction(() => window.heard.length === 1, null, { timeout: 10_000 });
    await page.evaluate(() => window.disconnect());
    await page.waitForFunction(() => window.events.some(e => e.id === 3 && e.message === 'provider-disconnected'));
    assert.deepEqual((await summary()).tracks, ['ended', 'ended', 'live']);
    await page.evaluate(() => window.tone(660, 0.35));
    await page.waitForTimeout(600);
    await page.evaluate(() => window.tone(880, 0.35));
    await page.waitForTimeout(400);
    await page.evaluate(() => window.command({ type: 'stop', id: 3 }));
    await page.waitForFunction(() => window.events.some(e => e.id === 3 && ['result', 'error'].includes(e.type)), null, { timeout: 15_000 });
    const recovered = await summary();
    assert.deepEqual(recovered.replayed, [440, 660, 880]);
    assert.deepEqual(recovered.tracks, ['ended', 'ended', 'ended']);
    assert.deepEqual(recovered.events.filter(e => e.id === 3 && e.type === 'result').map(e => [e.text, e.submit]),
      [['Please send message details tomorrow.', false]]);
    assert.equal(recovered.requests.filter(r => r.method === 'DELETE').length, 4);
    assert.equal(recovered.requests.filter(r => r.mode === 'transcribe' && r.dictation).length, 1);

    // Permission prompts cannot be aborted in Chromium. A cancelled hold
    // should yield its audio locks now and dispose of a late stream.
    await page.evaluate(() => { window.delayMicrophone = true; window.command({ type: 'start', id: 4 }); });
    await page.waitForFunction(() => window.grant);
    await page.evaluate(() => window.command({ type: 'cancel', id: 4 }));
    await page.waitForFunction(async () => {
      const { held, pending } = await navigator.locks.query();
      return ![...held, ...pending].some(lock => lock.name === 'breadboard:foreground-microphone');
    }, null, { timeout: 2000 });
    await page.evaluate(() => { window.delayMicrophone = false; window.grant(); });
    await page.waitForFunction(() => window.tracks[3]?.readyState === 'ended');
    assert.equal((await summary()).requests.filter(r => r.url === '/api/speech/subscription').length, 4);

    // A real login rejection must be visible to the user. Replaying a
    // recording or switching to the web provider cannot fix a rejected login.
    await page.evaluate(() => { window.rejectSignIn = true; window.command({ type: 'start', id: 5 }); });
    await page.waitForFunction(() => window.events.some(e => e.id === 5 && e.type === 'error'));
    const denied = await summary();
    assert.match(denied.events.find(e => e.id === 5 && e.type === 'error').message, /Reconnect your OpenAI account/);
    assert.equal(denied.requests.filter(r => r.url === '/api/speech/subscription').length, 5);
    assert.equal(denied.events.some(e => e.id === 5 && [e.type, e.message].some(value => ['result', 'fallback-started'].includes(value))), false);
    assert.deepEqual(denied.tracks, Array(5).fill('ended'));
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(JSON.stringify({ ...await summary(), errors, stats: await page.evaluate(() => window.stats()) }));
    throw error;
  }
});
