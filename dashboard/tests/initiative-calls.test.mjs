import assert from "node:assert/strict";
import "./helpers/dashboard-node-imports.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "bread-in-app-call-"));
process.env.BREADBOARD_DATA_DIR = home;
process.env.HERMES_HOME = path.join(home, "hermes");
process.env.BREADBOARD_TELEGRAM_BOT_TOKEN = "12345:isolated-test-token";
const { default: db } = await import("../src/lib/db.ts");
const { initiativeDeps } = await import("../src/lib/initiative/runtime.ts");
const { offerSuggestionCall, pollSuggestionCall, respondToSuggestionCall } = await import("../src/lib/initiative/calls.ts");
const { getTelegramStore } = await import("../src/lib/telegram/instance.ts");
const deps = initiativeDeps(), store = deps.store;
db.exec("INSERT INTO users(id,username,email,password_hash) VALUES(1,'alice','a@example.test','x'),(2,'bob','b@example.test','x')");
store.updateSettings(1, { mode: "on", quietStart: "00:00", quietEnd: "00:00" });
after(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });
function finding(text) {
  return store.recordFinding(1, { itemId: null, subjectKey: "deadline", category: "calendar",
    claim: text, messageText: text, status: "candidate" }, Date.now()).id;
}

test("offline, missed, interrupted and retried calls fall back without ringing twice or crossing accounts", async () => {
  store.updateSettings(1, { callFirst: true });
  const receiver = "a".repeat(32);
  let now = Date.now(), wakes = 0;
  const time = { now: () => now, wait: async () => { now += 1000; wakes++; } };
  const offline = finding("Offline finding.");
  assert.equal(await offerSuggestionCall(db, 1, offline, time), false);
  assert.equal(wakes, 0);
  pollSuggestionCall(db, 1, receiver, now);
  assert.equal(await offerSuggestionCall(db, 1, offline, time), false);
  assert.equal(wakes, 0);
  for (const scenario of ["no-answer", "declined", "interrupted", "crashed", "disabled", "answered"]) {
    store.updateSettings(1, { callFirst: true });
    const text = "The deadline has changed. " + scenario, id = finding(text);
    pollSuggestionCall(db, 1, receiver, now);
    let answered = false;
    const spoken = await offerSuggestionCall(db, 1, id, { ...time, wait: async () => {
      const { call } = pollSuggestionCall(db, 1, receiver, now);
      assert.equal(call.id, id);
      assert.equal(respondToSuggestionCall(db, 2, receiver, id, "answer", now), null);
      assert.equal(pollSuggestionCall(db, 1, "other-window", now).call, null);
      assert.equal(respondToSuggestionCall(db, 1, "other-window", id, "answer", now), null);
      if (scenario === "disabled") store.updateSettings(1, { callFirst: false });
      else if (scenario === "no-answer") now = call.expiresAt;
      else if (scenario === "declined") respondToSuggestionCall(db, 1, receiver, id, "decline", now);
      else if (!answered) {
        assert.equal(respondToSuggestionCall(db, 1, receiver, id, "spoken", now), null);
        assert.equal(respondToSuggestionCall(db, 1, receiver, id, "answer", now).text, text);
        answered = true;
      } else if (scenario === "crashed") now = call.expiresAt;
      else respondToSuggestionCall(db, 1, receiver, id, scenario === "answered" ? "spoken" : "failed", now);
    } });
    assert.equal(spoken, scenario === "answered");
    assert.equal(await offerSuggestionCall(db, 1, id, { now: () => now, wait: () => assert.fail("redial") }), spoken);
  }
});

test("the Settings switch rings the real browser and reads the suggestion, or sends one Telegram message", { timeout: 90_000 }, async t => {
  store.updateSettings(1, { mode: "on", callFirst: false });
  const tg = getTelegramStore();
  tg.claimOwner(1); tg.recordBot({ id: "77", username: "test_bot", name: "Test" });
  tg.updateSettings({ allowedUsers: ["123"] });
  tg.upsertChat({ chatId: "123", userId: 1, contactLabel: "Alice", contactHandle: "alice", isGroup: false });
  const bundle = await build({ bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    alias: { "@": path.join(root, "src") }, define: { "process.env": "{}" },
    plugins: [{ name: "fixture-path", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "path", namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const usePathname = () => '/dashboard';" }));
    } }], stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import Receiver from './src/app/components/initiative-call-receiver';
      import Settings from './src/app/components/settings-telegram-initiative';
      createRoot(document.getElementById('root')).render(<><Settings/><Receiver/></>);
    ` } });
  const messages = [], readings = [];
  let voiceAvailable = true;
  // Use the real HTTP handlers. Only the authenticated session identity is
  // supplied by the fixture; preferences and call transitions use SQLite.
  const auth = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "@/lib/server-auth" && context.parentURL?.endsWith("route.ts?call-fixture"))
      return { url: "data:text/javascript,export const requireUserId=async()=>1", shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => auth.deregister());
  const settingsApi = await import("../src/app/api/telegram/initiative/route.ts?call-fixture");
  const callsApi = await import("../src/app/api/initiative/calls/route.ts?call-fixture");
  // A short PCM sample exercises real media playback and its ended event.
  const wave = Buffer.alloc(44 + 1600);
  wave.write("RIFF"); wave.writeUInt32LE(wave.length - 8, 4); wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34); wave.write("data", 36); wave.writeUInt32LE(1600, 40);
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const json = (value, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/") return res.end('<div id="root"></div><script src="/app.js"></script>');
    if (req.url === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0].text);
    if (req.url === "/api/telegram/initiative") {
      const response = req.method === "PATCH" ? await settingsApi.PATCH(new Request("http://fixture/settings", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: raw,
      })) : await settingsApi.GET();
      return json(await response.json(), response.status);
    }
    if (req.url === "/api/initiative/calls") {
      const response = await callsApi.POST(new Request("http://fixture/calls", {
        method: "POST", headers: { "content-type": "application/json" }, body: raw,
      }));
      return json(await response.json(), response.status);
    }
    if (req.url === "/api/speech/settings") return json({ settings: { enabled: true, speechProvider: "local" } });
    if (req.url === "/api/speech/synthesize") {
      readings.push(body.text);
      if (!voiceAvailable) return json({ error: "Voice unavailable" }, 503);
      return res.writeHead(200, { "content-type": "audio/wav" }).end(wave);
    }
    if (req.url.endsWith("/sendMessage")) { messages.push(body); return json({ ok: true, result: { message_id: messages.length } }); }
    return json({}, 404);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.BREADBOARD_TELEGRAM_API_BASE = base;
  const executablePath = [chromium.executablePath(), "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(base);
  const toggle = page.getByRole("checkbox", { name: /Call me in Breadboard first/ });
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  const send = async text => { const id = finding(text); await deps.send(1, text, id); await deps.send(1, text, id); };
  await send("The first suggestion is message only.");
  assert.equal(messages.length, 1);
  const presence = page.waitForResponse(async response => response.url().endsWith("/api/initiative/calls") && (await response.json()).enabled);
  await toggle.click(); await presence;
  assert.equal(await toggle.isChecked(), true);
  const spoken = "Your assignment is due on Friday.";
  const delivery = send(spoken);
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await delivery;
  assert.deepEqual(readings, [spoken]); assert.equal(messages.length, 1);
  assert.equal(db.prepare("SELECT count(*) FROM conversation_messages WHERE content=? AND json_extract(metadata,'$.initiativeCallDelivered')=1").pluck().get(spoken), 1);
  const declined = send("You have a conflicting appointment.");
  await page.getByRole("button", { name: "Message me instead" }).click();
  await declined;
  voiceAvailable = false;
  const failed = send("Voice failure still reaches the owner.");
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await failed;
  assert.deepEqual(messages.map(x => x.text), ["The first suggestion is message only.", "You have a conflicting appointment.", "Voice failure still reaches the owner."]);
  assert.ok(messages.every(message => message.chat_id === "123"));
  store.updateSettings(1, { mode: "off" });
  await assert.rejects(send("Disabled suggestion."), /paused/);
  assert.equal(messages.length, 3);
});
