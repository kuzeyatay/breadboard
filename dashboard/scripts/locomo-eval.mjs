// LoCoMo over Breadboard's own memory code (history-recall.ts, history-notes.ts,
// memory-tools.ts), the same path longmemeval-eval.mjs exercises.
//
// Each LoCoMo sample is a long two-person conversation split into ~20-30 dated
// sessions. Every session becomes one chat of a single Breadboard user in a
// fresh in-memory database: speaker_a's turns are stored as the user's, speaker_b's
// as the other side, and every turn keeps its speaker's name ("Caroline: ...")
// because the questions name both people. Shared photos keep their BLIP caption.
// The question is asked from a new chat dated one day after the last session.
//
// Protocol as in the Mem0 / Zep reports: categories 1-4 (multi-hop, temporal,
// open-domain, single-hop), adversarial category 5 left out, scored by an
// LLM judge that accepts the same fact in other words or another date format.
//
// Dataset: https://github.com/snap-research/locomo (data/locomo10.json)
// usage (from dashboard/, BREADBOARD_ACTIVITY_MEMORY=off):
//   CHATMOCK=http://127.0.0.1:<port>/v1 node scripts/locomo-eval.mjs --data locomo10.json \
//     --agentic --notes --notesModel gpt-6-luna --llm 3 --out locomo.jsonl --resume
// Other flags: --samples conv-26,conv-30  --limit N per sample  --method full (whole
//   conversation in context, a long-context reference)  --judgeModel  --effort.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const DASH = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CHATMOCK = process.env.CHATMOCK || "http://127.0.0.1:8000/v1";
const MODEL = process.env.LME_MODEL || "gpt-6.2-sol";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, arg, i, all) => {
  if (arg.startsWith("--")) acc.push([arg.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
  return acc;
}, []));
if (!args.data) throw new Error("--data <locomo10.json> is required");
const method = args.method || "history";

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "locomo-"));
await import(pathToFileURL(`${DASH}/scripts/learn-worker-import-hook.mjs`).href);
const history = await import(pathToFileURL(`${DASH}/src/lib/conversations/history-recall.ts`).href);
const notesLib = await import(pathToFileURL(`${DASH}/src/lib/conversations/history-notes.ts`).href);
const memoryTools = await import(pathToFileURL(`${DASH}/src/lib/conversations/memory-tools.ts`).href);
const historyExpander = await import(pathToFileURL(`${DASH}/src/lib/conversations/history-recall-expansion.ts`).href).catch(() => null);
const Database = createRequire(`${DASH}/package.json`)("better-sqlite3");

let slots = Number(args.llm || 3); const waiters = [];
async function limited(fn) { while (slots <= 0) await new Promise((r) => waiters.push(r)); slots -= 1; try { return await fn(); } finally { slots += 1; waiters.shift()?.(); } }

async function chat(messages, { model = MODEL, retries = 5, tools, full = false } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(`${CHATMOCK}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages, reasoning_effort: args.effort || "low", ...(tools ? { tools } : {}) }),
        signal: AbortSignal.timeout(240_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
      const body = await response.json();
      if (full) return body.choices?.[0]?.message ?? { role: "assistant", content: "" };
      return body.choices?.[0]?.message?.content ?? "";
    } catch (error) {
      if (attempt >= retries || (tools && /^HTTP 400/.test(String(error?.message)))) throw error;
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
}

const NOTES_CACHE = args.cache || "locomo_notes_cache.jsonl";
const notesCache = new Map();
if (fs.existsSync(NOTES_CACHE)) for (const line of fs.readFileSync(NOTES_CACHE, "utf8").split(/\r?\n/).filter(Boolean)) { try { const r = JSON.parse(line); notesCache.set(r.k, r.v); } catch {} }
async function notesComplete({ system, user }) {
  const k = crypto.createHash("sha1").update(system + "|" + user).digest("hex");
  if (notesCache.has(k)) return notesCache.get(k);
  const v = await limited(() => chat([{ role: "system", content: system }, { role: "user", content: user }], { model: args.notesModel || MODEL }));
  notesCache.set(k, v); fs.appendFileSync(NOTES_CACHE, JSON.stringify({ k, v }) + "\n");
  return v;
}
async function expand(query) {
  const prompt = historyExpander?.expansionPrompt ? historyExpander.expansionPrompt(query) : null;
  if (!prompt) return [];
  return historyExpander.parseExpansion(await limited(() => chat([{ role: "user", content: prompt }], { model: args.expandModel || MODEL })));
}

const MONTHS = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
// "1:56 pm on 8 May, 2023" -> Date (UTC, wall-clock as written)
function parseWhen(text) {
  const m = /(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+(\w+),?\s+(\d{4})/i.exec(text);
  if (!m) throw new Error(`unparsed date: ${text}`);
  let hour = Number(m[1]) % 12; if (m[3].toLowerCase() === "pm") hour += 12;
  return new Date(Date.UTC(Number(m[6]), MONTHS[m[5].toLowerCase()], Number(m[4]), hour, Number(m[2])));
}
const sqlStamp = (d) => d.toISOString().slice(0, 19).replace("T", " ");
const turnText = (t) => `${t.speaker}: ${t.text}${t.blip_caption ? ` [shares a photo: ${t.blip_caption}]` : ""}`;

function sessionsOf(sample) {
  const c = sample.conversation;
  return Object.keys(c).filter((k) => /^session_\d+$/.test(k)).sort((a, b) => Number(a.split("_")[1]) - Number(b.split("_")[1]))
    .filter((k) => Array.isArray(c[k]) && c[k].length && c[`${k}_date_time`])
    .map((k) => ({ key: k, when: parseWhen(c[`${k}_date_time`]), whenText: c[`${k}_date_time`], turns: c[k] }));
}

function buildDb(sample) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, public_id TEXT, user_id INTEGER, title TEXT, surface TEXT, updated_at TEXT,
      temporary INTEGER DEFAULT 0, default_garden_id INTEGER, buzz_room_id INTEGER);
    CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, role TEXT, content TEXT, status TEXT,
      order_index INTEGER, created_at TEXT, updated_at TEXT, metadata TEXT);
  `);
  const a = sample.conversation.speaker_a;
  const sessions = sessionsOf(sample);
  const conv = db.prepare("INSERT INTO conversations (id, public_id, user_id, title, surface, updated_at) VALUES (?, ?, 7, ?, 'dashboard_terminal', ?)");
  const msg = db.prepare("INSERT INTO conversation_messages (conversation_id, role, content, status, order_index, created_at, updated_at) VALUES (?, ?, ?, 'complete', ?, ?, ?)");
  const dia = new Map(); // message id -> dia_id
  db.transaction(() => {
    sessions.forEach((s, i) => {
      const at = sqlStamp(s.when);
      conv.run(i + 1, s.key, turnText(s.turns[0]).slice(0, 60), at);
      s.turns.forEach((t, j) => {
        const info = msg.run(i + 1, t.speaker === a ? "user" : "assistant", turnText(t), j, at, at);
        dia.set(Number(info.lastInsertRowid), t.dia_id);
      });
    });
    const last = sessions.at(-1).when;
    conv.run(9999, "current", "New chat", sqlStamp(new Date(last.getTime() + 86_400_000)));
  })();
  return { db, dia, sessions, now: new Date(sessions.at(-1).when.getTime() + 86_400_000) };
}

const CATEGORY = { 1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop" };

function systemFor(sample) {
  const { speaker_a: a, speaker_b: b } = sample.conversation;
  return `You are Breadboard, a helpful assistant with memory of earlier chats. Those chats record conversations between ${a} and ${b}; every line is prefixed with its speaker. Answer the question about them directly and concisely, in a short phrase where possible. Resolve relative times ("last week", "yesterday") against the date of the chat they were said in, and give absolute dates.`;
}

async function agenticAnswer(messages, input, db, trace) {
  const tools = memoryTools.memoryToolsForChat(false);
  const rounds = Number(args.toolRounds || 4);
  for (let round = 0; round <= rounds; round += 1) {
    const last = round === rounds;
    const message = await limited(() => chat(messages, { tools: last ? undefined : tools, full: true }))
      .catch((error) => {
        if (last || !/HTTP 400/.test(String(error?.message))) throw error;
        return limited(() => chat(messages.filter((m) => m.role !== "tool" && !m.tool_calls), { full: true }));
      });
    const calls = message.tool_calls ?? [];
    if (!calls.length || last) return message.content ?? "";
    messages.push({ role: "assistant", content: message.content ?? null, tool_calls: calls });
    for (const call of calls) {
      const output = await memoryTools.runMemoryTool(call.function?.name, call.function?.arguments, input, { database: db, ...(args.expand ? { expand } : {}) });
      trace.push({ tool: call.function?.name, args: call.function?.arguments, chars: output.length });
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }
  return "";
}

// Judge in the style of the Mem0 LoCoMo evaluation: generous on wording and
// date format, strict on the fact.
const judgePrompt = (q, gold, response) => `Your task is to label an answer to a question as CORRECT or WRONG. You get a question, a gold (ground truth) answer, and a generated answer. The question asks about something one person in a conversation said or did.

Be generous: if the generated answer touches the same fact as the gold answer, count it as CORRECT, even if it is longer or worded differently. For a time question, count it CORRECT if it names the same date or period as the gold answer, even in another format (e.g. "May 7th" vs "7 May"). A generated answer that gives a different fact, says it does not know, or contradicts the gold answer is WRONG.

Question: ${q}
Gold answer: ${gold}
Generated answer: ${response}

Reply with one word: CORRECT or WRONG.`;

async function runOne(sample, ctx, qa) {
  const started = Date.now();
  const input = { userId: 7, conversationId: 9999, query: qa.question, surface: "dashboard_terminal", now: ctx.now };
  const result = { sample: sample.sample_id, id: `${sample.sample_id}#${qa.index}`, category: CATEGORY[qa.category], gated: history.looksPersonal(qa.question) };
  let messages;
  if (method === "full") {
    const hay = ctx.sessions.map((s, i) => `### Chat ${i + 1} — ${s.whenText}\n${s.turns.map(turnText).join("\n")}`).join("\n\n");
    messages = [{ role: "system", content: `${systemFor(sample)}\n\nHere are the earlier chats:\n\n${hay}` }, { role: "user", content: qa.question }];
  } else {
    // Recall fires on every question here: LoCoMo questions are third-person
    // ("When did Caroline ...") and would mostly miss the personal-question gate,
    // which `gated` records separately.
    const got = await history.recallHistory(input, { database: ctx.db, ...(args.expand ? { expand } : {}) });
    const text = history.renderHistoryRecall(got.rounds, input.now, got.notes, { chatIds: Boolean(args.agentic) });
    result.contextChars = text.length;
    const found = new Set();
    for (const round of got.rounds) for (const part of [round.user, round.assistant]) if (part && ctx.dia.has(part.id)) found.add(ctx.dia.get(part.id));
    const evidence = (qa.evidence || []).filter((e) => typeof e === "string");
    result.evidenceRecall = evidence.length ? evidence.filter((e) => found.has(e)).length / evidence.length : null;
    messages = [{ role: "system", content: [systemFor(sample), text, args.agentic ? memoryTools.MEMORY_TOOLS_GUIDE : ""].filter(Boolean).join("\n\n") }, { role: "user", content: qa.question }];
  }
  if (args.agentic && method !== "full") {
    const trace = [];
    result.response = await agenticAnswer(messages, input, ctx.db, trace);
    result.tools = trace;
  } else {
    result.response = await limited(() => chat(messages));
  }
  const verdict = await limited(() => chat([{ role: "user", content: judgePrompt(qa.question, String(qa.answer), result.response) }], { model: args.judgeModel || MODEL }));
  result.correct = /\bCORRECT\b/i.test(verdict) && !/\bWRONG\b/i.test(verdict);
  result.answer = qa.answer;
  result.ms = Date.now() - started;
  return result;
}

let samples = JSON.parse(fs.readFileSync(args.data, "utf8"));
if (args.samples) { const keep = new Set(String(args.samples).split(",")); samples = samples.filter((s) => keep.has(s.sample_id)); }
const outFile = args.out || null;
const done = new Set();
const results = [];
if (outFile && fs.existsSync(outFile) && args.resume) for (const line of fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean)) { const r = JSON.parse(line); results.push(r); done.add(r.id); }

const concurrency = Number(args.concurrency || 3);
for (const sample of samples) {
  let questions = sample.qa.map((q, index) => ({ ...q, index })).filter((q) => CATEGORY[q.category]);
  if (args.limit) questions = questions.slice(0, Number(args.limit));
  questions = questions.filter((q) => !done.has(`${sample.sample_id}#${q.index}`));
  if (!questions.length) continue;
  const ctx = buildDb(sample);
  if (args.notes && method !== "full") {
    process.stderr.write(`${sample.sample_id}: writing notes for ${ctx.sessions.length} chats\n`);
    await Promise.all(ctx.sessions.map((_, i) => notesLib.updateHistoryNotes(i + 1, { database: ctx.db, complete: notesComplete })));
  }
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < questions.length) {
      const qa = questions[next++];
      try {
        const r = await runOne(sample, ctx, qa);
        results.push(r);
        if (outFile) fs.appendFileSync(outFile, JSON.stringify(r) + "\n");
        process.stderr.write(`${results.length} ${r.correct ? "✓" : "✗"} ${r.category} ${r.id}\n`);
      } catch (error) {
        process.stderr.write(`ERR ${sample.sample_id}#${qa.index}: ${error.message}\n`);
      }
    }
  }));
  ctx.db.close();
}

const pct = (n, d) => (d ? (100 * n / d).toFixed(1) + "%" : "-");
const groups = new Map();
for (const r of results) for (const key of ["ALL", r.category]) { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(r); }
console.log(`LoCoMo method=${method}${args.agentic ? " +agentic" : ""}${args.notes ? " +notes" : ""}${args.expand ? " +expand" : ""} model=${MODEL} n=${results.length}`);
for (const [key, list] of [...groups.entries()].sort()) {
  const ev = list.filter((r) => r.evidenceRecall != null);
  console.log([key.padEnd(12), `n=${String(list.length).padStart(4)}`, `J=${pct(list.filter((r) => r.correct).length, list.length)}`,
    ev.length ? `evidenceR=${pct(ev.reduce((s, r) => s + r.evidenceRecall, 0), ev.length)}` : "",
    `gate=${pct(list.filter((r) => r.gated).length, list.length)}`].join("  "));
}
