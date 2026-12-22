// Opt-in Windows QA. A private profile, one generated WAV, and a test-owned
// WinForms field. No running Breadboard process, microphone or CDP required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { build } = require('../../../dashboard/node_modules/esbuild');

async function startBridge(root) {
  const cwd = path.join(root, 'services/chatmock');
  // Match runtime-core's codex_home for this checkout (Hot/Lean). A
  // packaged install has a separate profile. Never guess across profiles.
  const login = process.env.CHATMOCK_AUTH_FILE || path.join(root, '.runtime/codex-desktop/auth.json');
  assert.ok(fs.existsSync(login), 'Set CHATMOCK_AUTH_FILE to an existing Breadboard login');
  const child = spawn(path.join(cwd, '.venv/Scripts/python.exe'), ['-u', '-c', `
from flask import Flask
from werkzeug.serving import make_server
from chatmock import subscription_voice as voice
import sys, threading
from chatmock.utils import load_chatgpt_tokens, _should_refresh_access_token
selected = voice.selected_auth()
token, account, _ = load_chatgpt_tokens(ensure_fresh=False, selected=selected) if selected else (None, None, None)
# A read-only QA reference cannot persist a rotated refresh token. Require
# a current sign-in instead of refreshing it behind the running app.
if not token or not account or _should_refresh_access_token(token, selected[0].get('last_refresh')):
    print("sign-in-required", flush=True)
    sys.exit(1)
app = Flask("isolated-dictation")
app.register_blueprint(voice.voice_bp)
server = make_server("127.0.0.1", 0, app, threaded=True)
threading.Thread(target=server.serve_forever, daemon=True).start()
print(server.server_port, flush=True)
try:
    sys.stdin.buffer.read()
finally:
    server.shutdown()
    voice.close_all()
    server.server_close()
`], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CHATMOCK_AUTH_FILE: login, CHATMOCK_AUTH_READ_ONLY: '1' } });
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, 'exit');
  const close = async () => { child.stdin.end(); await exited; };
  try {
    const first = await Promise.race([once(lines, 'line').then(([line]) => line), exited.then(() => null)]);
    assert.notEqual(first, 'sign-in-required', 'The selected Breadboard profile needs an up-to-date native OpenAI sign-in for read-only QA');
    const port = Number(first);
    assert.ok(Number.isInteger(port) && port > 0, 'The isolated ChatMock bridge could not start');
    return { base: 'http://127.0.0.1:' + port, close };
  } catch (error) { await close(); throw error; }
}

// Bundle the actual route handlers, origin checks, loopback transport and
// secret generation. Only the dashboard's account/DB boundary is replaced.
async function routes(root, base, settings) {
  const dashboard = path.join(root, 'dashboard');
  const stubs = {
    'server-only': '',
    'next/server': 'export const NextResponse=Response;',
    '@/lib/chatmock-server': 'export const localChatmockBaseUrl=()=>'+JSON.stringify(base),
    '@/lib/db': 'export default {};',
    '@/lib/server-auth': `
      export const requireUserId=async()=>1;
      export class RouteError extends Error {constructor(status,message){super(message);this.status=status;}}
      export const routeErrorResponse=e=>Response.json({error:e.message},{status:e.status||500});`,
    '@/lib/speech/settings': 'export const getSpeechSettings=()=>('+JSON.stringify(settings)+');',
    '@/lib/speech/assistant-store': 'export const readVoiceAssistantPreferences=()=>({startVoiceOnStartup:true})',
    '@/lib/speech/elevenlabs-credentials': 'export const elevenLabsCredentialStatus=()=>{};',
    '@/lib/speech/web-speech': 'export const webSpeechStatus=()=>{};',
    '@/lib/speech/voicebox-client': 'export const voiceboxJson=()=>{};',
    '@/lib/speech/voice-model': 'export const requiredModelName=()=>{};',
  };
  const bundle = await build({ stdin: { resolveDir: dashboard, loader: 'ts', contents: `
    export * as prepare from './src/app/api/speech/prepare/route';
    export * as allocation from './src/app/api/speech/subscription/route';
    export * as session from './src/app/api/speech/subscription/[sessionId]/route';
  ` }, tsconfig: path.join(dashboard, 'tsconfig.json'), bundle: true, write: false, platform: 'node', format: 'cjs',
    plugins: [{ name: 'isolated-profile', setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(stubs, path) ? { path, namespace: 'stub' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({ contents: stubs[path], loader: 'js' }));
    } }] });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

exports.create = async ({ root, directory, isolated }) => {
  const live = isolated === 'chatgpt';
  const token = randomBytes(32).toString('hex');
  const settings = { enabled: true, speechProvider: live ? 'chatgpt' : 'local', openaiVoice: 'cove', transcriptionLanguage: null };
  const bridge = live ? await startBridge(root) : undefined;
  let api;
  try { if (bridge) api = await routes(root, bridge.base, settings); }
  catch (error) { await bridge?.close(); throw error; }
  let origin, warmed = false, calls = 0, deletes = 0, capturedMs = 0, startedAt;
  let times = {};
  const mark = name => { if (startedAt !== undefined) times[name] ??= Math.round(performance.now() - startedAt); };
  return {
    close: async () => { await bridge?.close(); },
    authorized: req => req.headers['x-isolated-dictation'] === token,
    attach(session, base) {
      origin = base;
      session.webRequest.onBeforeSendHeaders({ urls: [origin + '/api/speech/*'] }, (details, done) => {
        if (new URL(details.url).origin === origin) details.requestHeaders['X-Isolated-Dictation'] = token;
        done({ requestHeaders: details.requestHeaders });
      });
    },
    async forward(req) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      const json = body => ({ status: 200, body: JSON.stringify(body) });
      if (req.url === '/api/speech/settings') return json({ userId: '1', settings });
      if (!live) {
        if (req.url === '/api/speech/prepare') return json({ ready: true });
        assert.equal(req.url, '/api/speech/transcribe');
        const offset = data.indexOf('RIFF');
        assert.ok(offset >= 0);
        const wav = data.subarray(offset);
        capturedMs = Math.round(1000 * wav.readUInt32LE(40) / wav.readUInt32LE(28));
        assert.ok(capturedMs > 1500 && wav.subarray(44).some(value => value > 32));
        return json({ text: 'Testing Breadboard dictation. The blue bicycle is beside the river.' });
      }
      const request = new Request(origin + req.url, { method: req.method,
        headers: { origin, 'content-type': 'application/json' }, body: data.length ? data : undefined });
      let response;
      if (req.url === '/api/speech/prepare') {
        response = await api.prepare.POST(request);
        warmed = response.ok && (await response.clone().json()).ready;
      } else if (req.url === '/api/speech/subscription') {
        // Never bill a retry, accidental idle allocation, or output reader.
        if (!startedAt || ++calls > 1 || JSON.parse(data).dictation !== true) {
          return { status: 409, body: JSON.stringify({ error: 'Only one live dictation session is permitted.' }) };
        }
        mark('allocation-request');
        response = await api.allocation.POST(request);
        mark('allocation-response');
      } else {
        const sessionId = new URL(request.url).pathname.split('/').pop();
        assert.ok(['GET', 'DELETE'].includes(req.method));
        response = await api.session[req.method](request, { params: Promise.resolve({ sessionId }) });
        if (req.method === 'DELETE' && response.ok) deletes++;
      }
      if (!response.ok) console.error('Isolated bridge request failed', response.status, (await response.clone().json()).error);
      return { status: response.status, body: await response.text() };
    },
    observe(controller, ipcMain) {
      const receive = controller.receive.bind(controller);
      controller.receive = notice => {
        if (['start', 'stop', 'inserted', 'previewed', 'cancel'].includes(notice.type)) mark(notice.type);
        receive(notice);
        if (notice.type === 'start') mark('main-dispatched');
      };
      ipcMain.on('breadboard:dictation-report', (_, notice) => {
        if (notice.type === 'diagnostic') mark(notice.message);
        if (notice.type === 'result') mark('result');
      });
    },
    async verify({ window, command, events, commits, until, sleep, error }) {
      let codecMs;
      if (live) {
        await until(() => warmed, 'local worker prepared');
        await until(async () => {
          codecMs = await window.webContents.executeJavaScript('window.codecMs');
          return Number.isFinite(codecMs);
        }, 'local codecs prepared');
      }
      assert.equal(calls, 0);
      const wav = fs.readFileSync(path.join(directory, 'sample.wav'));
      const duration = Math.round(1000 * wav.readUInt32LE(wav.indexOf('data') + 4) / wav.readUInt32LE(28));
      assert.ok(duration > 1500 && duration < 12000);
      await command('focus');
      await sleep(400);
      let focusedFrom;
      await until(async () => {
        const state = await command('snapshot');
        if (!state.focused || !state.foreground) { focusedFrom = undefined; return false; }
        focusedFrom ??= performance.now();
        return performance.now() - focusedFrom >= 600;
      }, 'test-owned field must be foreground', 60_000);
      const check = () => {
        if (error()) throw Error(error() + ' | ' + JSON.stringify(times));
        const cancelled = events.find(event => event.type === 'cancel');
        if (cancelled) throw Error('Test field cancelled: ' + cancelled.reason + ' | ' + JSON.stringify(times));
      };
      const runs = [];
      const count = live ? 1 : Math.min(10, Math.max(1, Number(process.env.BREADBOARD_DICTATION_REPEATS) || 1));
      for (let i = 0; i < count; i++) {
        times = {};
        if (i) {
          await command(i === 1 ? 'selection' : 'clear');
          await sleep(350);
        }
        startedAt = performance.now();
        // Exclude the harness's independent foreground verification. The
        // production helper's own focus checks are part of the measurement.
        startedAt += (await command('start')).guardMs;
        await until(() => { check(); return times['capture-started'] !== undefined; }, 'capture started', 5000);
        // The generated WAV ends in a one-second pause. Release shortly
        // after the last word instead of waiting for a provider response.
        await sleep(duration - 650);
        mark('release');
        await command('stop');
        await until(() => { check(); return times.inserted !== undefined; }, 'native text insertion', 65_000);
        // SendInput acknowledges queueing before the editor processes all
        // the characters. Measure visible completion in the field itself.
        const expected = i === 1 ? 'Before ' + commits[i]?.text + ' after' : commits[i]?.text;
        let result;
        await until(async () => {
          result = await command('snapshot');
          return result.text === expected;
        }, 'full text visible in the verification field', 5_000);
        mark('visible');
        console.log('Isolated timings', JSON.stringify(times));
        if (live) await until(() => deletes === 1, 'subscription session closed', 10_000);
        assert.ok(result.focused && result.foreground);
        assert.equal(result.other, 'untouched');
        assert.equal(result.submits, 0);
        assert.equal(commits.length, i + 1);
        assert.equal(result.text, expected);
        assert.match(commits[i].text, /testing.*bread\s*board.*dictation.*blue.*bicycle.*river/is);
        if (i === 1) {
          assert.equal(result.edits, 1, 'one native edit for the whole sentence');
          assert.ok(result.undo);
          assert.equal((await command('undo')).text, 'Before REPLACE after');
        }
        assert.equal(calls, live ? 1 : 0);
        assert.equal(await window.webContents.executeJavaScript('window.streams.filter(s=>s.getTracks().every(t=>t.readyState==="ended")).length'), i + 1);
        runs.push({ inserted: result.text, edits: result.edits, capturedMs: capturedMs || undefined, shortcutToCaptureMs: times['capture-started'],
          releaseToInsertionMs: times.visible - times.release, times });
      }
      return { passed: true, checkedAt: new Date().toISOString(), provider: live ? 'ChatGPT subscription' : 'offline response fixture',
        source: 'Windows generated speech', stimulus: 'Ctrl+Shift hook callback', sessions: calls, closed: deletes, codecMs, durationMs: duration, runs };
    },
  };
};
