// LongMemEval-S over Breadboard's own memory code (history-recall.ts, history-notes.ts).
//
// Each question's ~50 haystack sessions become chats of one user in a fresh
// in-memory database; the question is asked from a new chat. Retrieval mode
// needs no model and reports session recall; QA mode answers with a reader
// model through ChatMock and grades with LongMemEval's own judge prompts.
//
// Dataset: https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned
//   (longmemeval_s_cleaned.json)
// usage:
//   node scripts/longmemeval-eval.mjs --data <longmemeval_s.json> --mode retrieval
//   CHATMOCK=http://127.0.0.1:<port>/v1 node scripts/longmemeval-eval.mjs --data <file> --mode qa \
//     --stratify 10 --expand --notes --notesModel gpt-6-luna --expandModel gpt-6-luna --out results.jsonl
// Other flags: --method baseline (earlier-chats.ts, today's path), --limit/--offset/--ids,
//   --concurrency (questions in flight), --llm (model calls in flight), --effort, --judgeModel.
// Notes calls are cached in notes_cache.jsonl in the working directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const DASH = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const CHATMOCK = process.env.CHATMOCK || "http://127.0.0.1:8000/v1";
const MODEL = process.env.LME_MODEL || "gpt-6.2-sol";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, arg, i, all) => {
  if (arg.startsWith("--")) acc.push([arg.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
  return acc;
}, []));
if (!args.data) throw new Error("--data <longmemeval_s_cleaned.json> is required");
const DATA = args.data;
const mode = args.mode || "retrieval";
const method = args.method || "history";

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lme-"));
await import(pathToFileURL(`${DASH}/scripts/learn-worker-import-hook.mjs`).href);
const history = await import(pathToFileURL(`${DASH}/src/lib/conversations/history-recall.ts`).href);
const notesLib = await import(pathToFileURL(`${DASH}/src/lib/conversations/history-notes.ts`).href);
import crypto from "node:crypto";
const NOTES_CACHE = args.cache || "notes_cache.jsonl";
const notesCache = new Map();
if (fs.existsSync(NOTES_CACHE)) for (const line of fs.readFileSync(NOTES_CACHE, "utf8").split(/\r?\n/).filter(Boolean)) { try { const r = JSON.parse(line); notesCache.set(r.k, r.v); } catch {} }
let slots = Number(args.llm || 8); const waiters = [];
async function limited(fn) { while (slots <= 0) await new Promise((r) => waiters.push(r)); slots -= 1; try { return await fn(); } finally { slots += 1; waiters.shift()?.(); } }
async function notesComplete({ system, user }) {
  const k = crypto.createHash("sha1").update(system + "|" + user).digest("hex");
  if (notesCache.has(k)) return notesCache.get(k);
  const v = await limited(() => chat([{ role: "system", content: system }, { role: "user", content: user }], { model: args.notesModel || MODEL }));
  notesCache.set(k, v); fs.appendFileSync(NOTES_CACHE, JSON.stringify({ k, v }) + String.fromCharCode(10));
  return v;
}
const earlier = await import(pathToFileURL(`${DASH}/src/lib/conversations/earlier-chats.ts`).href);
const Database = createRequire(`${DASH}/package.json`)("better-sqlite3");

let data = JSON.parse(fs.readFileSync(DATA, "utf8"));
if (args.stratify) {
  // N per question type, abstention included proportionally, deterministic.
  const per = Number(args.stratify);
  const byType = new Map();
  for (const q of data) {
    const key = q.question_type + (q.question_id.endsWith("_abs") ? "_abs" : "");
    if (!byType.has(key)) byType.set(key, []);
    byType.get(key).push(q);
  }
  data = [...byType.entries()].flatMap(([key, list]) => {
    const take = key.endsWith("_abs") ? Math.max(1, Math.round(per / 4)) : per;
    const step = Math.max(1, Math.floor(list.length / take));
    return list.filter((_, i) => i % step === 0).slice(0, take);
  });
}
if (args.ids) {
  const ids = new Set(String(args.ids).split(","));
  data = data.filter((q) => ids.has(q.question_id));
}
if (args.offset) data = data.slice(Number(args.offset));
if (args.limit) data = data.slice(0, Number(args.limit));

const stamp = (value) => {
  const m = /(\d{4})\/(\d{2})\/(\d{2})\s*\(\w+\)\s*(\d{2}):(\d{2})/.exec(value);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:00` : value;
};

function buildDb(q) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, public_id TEXT, user_id INTEGER, title TEXT, surface TEXT, updated_at TEXT,
      temporary INTEGER DEFAULT 0, default_garden_id INTEGER, buzz_room_id INTEGER);
    CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, role TEXT, content TEXT, status TEXT,
      order_index INTEGER, created_at TEXT, updated_at TEXT, metadata TEXT);
  `);
  const conv = db.prepare("INSERT INTO conversations (id, public_id, user_id, title, surface, updated_at) VALUES (?, ?, 7, ?, 'dashboard_terminal', ?)");
  const msg = db.prepare("INSERT INTO conversation_messages (conversation_id, role, content, status, order_index, created_at, updated_at) VALUES (?, ?, ?, 'complete', ?, ?, ?)");
  const turnIndex = new Map(); // message id -> {session, hasAnswer}
  db.transaction(() => {
    q.haystack_sessions.forEach((session, s) => {
      const id = s + 1;
      const at = stamp(q.haystack_dates[s]);
      const firstUser = session.find((t) => t.role === "user")?.content ?? "Chat";
      conv.run(id, q.haystack_session_ids[s], firstUser.replace(/\s+/g, " ").slice(0, 60), at);
      session.forEach((turn, t) => {
        const info = msg.run(id, turn.role, turn.content, t, at, at);
        turnIndex.set(Number(info.lastInsertRowid), { session: q.haystack_session_ids[s], hasAnswer: Boolean(turn.has_answer) });
      });
    });
    // The chat the question is asked in.
    conv.run(9999, "current", "New chat", stamp(q.question_date));
  })();
  return { db, turnIndex };
}

async function chat(messages, { model = MODEL, retries = 4, tools, full = false } = {}) {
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
      // A 400 is the request itself; sending it again changes nothing.
      if (attempt >= retries || (tools && /^HTTP 400/.test(String(error?.message)))) throw error;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}


const historyExpander = await import(pathToFileURL(`${DASH}/src/lib/conversations/history-recall-expansion.ts`).href).catch(() => null);
// --vectors: meaning search with the local model, vectors cached by text (int8).
const vectorsLib = await import(pathToFileURL(`${DASH}/src/lib/conversations/history-vectors.ts`).href);
const VECTOR_CACHE = args.vectorCache || "vector_cache.jsonl";
const vectorCache = new Map();
if (args.vectors && fs.existsSync(VECTOR_CACHE)) for (const line of fs.readFileSync(VECTOR_CACHE, "utf8").split(/\r?\n/).filter(Boolean)) { try { const r = JSON.parse(line); vectorCache.set(r.k, r.v); } catch {} }
let embedSlots = 1; const embedWaiters = [];
async function embedLimited(fn) { while (embedSlots <= 0) await new Promise((r) => embedWaiters.push(r)); embedSlots--; try { return await fn(); } finally { embedSlots++; embedWaiters.shift()?.(); } }
async function cachedEmbed(texts) {
  const keys = texts.map((t) => crypto.createHash("sha1").update(t).digest("base64"));
  const missing = [...new Set(keys.map((k, i) => vectorCache.has(k) ? -1 : i).filter((i) => i >= 0))];
  for (let start = 0; start < missing.length; start += 32) {
    const batch = missing.slice(start, start + 32);
    const vectors = await embedLimited(async () => {
      for (let attempt = 0; ; attempt++) {
        const r = await fetch(`${CHATMOCK}/embeddings`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer x" }, body: JSON.stringify({ model: "local/bge-small-en-v1.5", input: batch.map((i) => texts[i].toWellFormed()) }) });
        if (r.ok) return (await r.json()).data.map((d) => d.embedding);
        if (attempt >= 4) throw new Error(`embeddings ${r.status}`);
        await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
      }
    });
    const lines = [];
    batch.forEach((i, j) => { const v = vectors[j]; let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; const q = Buffer.from(Int8Array.from(v, (x) => Math.round((x / n) * 127)).buffer).toString("base64"); vectorCache.set(keys[i], q); lines.push(JSON.stringify({ k: keys[i], v: q })); });
    fs.appendFileSync(VECTOR_CACHE, lines.join("\n") + "\n");
  }
  return keys.map((k) => Array.from(new Int8Array(Buffer.from(vectorCache.get(k), "base64").buffer.slice(0))));
}
const vectorOptions = args.vectors ? { embed: cachedEmbed } : { vectors: false };

async function expand(query) {
  const prompt = historyExpander?.expansionPrompt ? historyExpander.expansionPrompt(query) : null;
  if (!prompt) return [];
  const text = await limited(() => chat([{ role: "user", content: prompt }], { model: args.expandModel || MODEL }));
  return historyExpander.parseExpansion(text);
}

async function context(q, db) {
  const input = { userId: 7, conversationId: 9999, query: q.question, surface: "dashboard_terminal", now: new Date(stamp(q.question_date).replace(" ", "T") + "Z") };
  if (method === "baseline") {
    const text = earlier.recallEarlierConversations(input, db);
    return { text, ids: [...text.matchAll(/^## "/gm)].length ? null : [] };
  }
  if (method === "full") {
    // Oracle-free upper reference: the whole haystack (long-context reader).
    return { text: null, ids: null };
  }
  if (args.notes) {
    const ids = db.prepare("SELECT id FROM conversations WHERE id <> 9999").pluck().all();
    await Promise.all(ids.map((id) => notesLib.updateHistoryNotes(id, { database: db, complete: notesComplete })));
  }
  // --vectors note|message|note,message (bare --vectors: both)
  if (args.vectors) {
    const kinds = args.vectors === true ? undefined : String(args.vectors).split(",");
    await vectorsLib.fillHistoryVectors(7, { database: db, embed: cachedEmbed, limit: 1_000_000, kinds });
  }
  const options = { database: db, ...(args.expand ? { expand } : {}), ...vectorOptions,
    ...(args.budget ? { budgetCharacters: Number(args.budget) } : {}), ...(args.rounds ? { maxRounds: Number(args.rounds) } : {}) };
  const got = history.looksPersonal(q.question) || args.ungated ? await history.recallHistory(input, options) : { rounds: [], notes: [] };
  return { text: history.renderHistoryRecall(got.rounds, input.now, got.notes, { chatIds: Boolean(args.agentic) }), rounds: got.rounds, notes: got.notes, input };
}

// --agentic: the reader may search memory again with Breadboard's memory
// tools (memory-tools.ts) before answering, as a turn in the app can.
const memoryTools = await import(pathToFileURL(`${DASH}/src/lib/conversations/memory-tools.ts`).href);
const MAX_TOOL_ROUNDS = Number(args.toolRounds || 4);
async function agenticAnswer(messages, input, db, trace) {
  const tools = memoryTools.memoryToolsForChat(false);
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const last = round === MAX_TOOL_ROUNDS;
    // As in the app (direct-turn-service.ts): a provider that rejects the
    // tools (HTTP 400) gets the same request without them and must answer.
    const message = await limited(() => chat(messages, { tools: last ? undefined : tools, full: true }))
      .catch((error) => {
        if (last || !/HTTP 400/.test(String(error?.message))) throw error;
        return limited(() => chat(messages.filter((m) => m.role !== "tool" && !m.tool_calls), { full: true }));
      });
    const calls = message.tool_calls ?? [];
    if (!calls.length || last) return message.content ?? "";
    messages.push({ role: "assistant", content: message.content ?? null, tool_calls: calls });
    for (const call of calls) {
      const output = await memoryTools.runMemoryTool(call.function?.name, call.function?.arguments, input,
        { database: db, ...(args.expand ? { expand } : {}), ...vectorOptions });
      trace.push({ tool: call.function?.name, args: call.function?.arguments, chars: output.length });
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }
  return "";
}

const SYSTEM = "You are Breadboard, a helpful personal assistant. Answer the user's message directly and concisely.";

const JUDGE = {
  default: (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "temporal-reasoning": (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "knowledge-update": (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "single-session-preference": (q, a, r) => `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${q}\n\nRubric: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  abstention: (q, a, r) => `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${q}\n\nExplanation: ${a}\n\nModel Response: ${r}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`,
};

async function runOne(q) {
  const { db, turnIndex } = buildDb(q);
  const started = Date.now();
  const ctx = await context(q, db);
  const retrievalMs = Date.now() - started;
  const result = { id: q.question_id, type: q.question_type, abs: q.question_id.endsWith("_abs"), retrievalMs, contextChars: ctx.text?.length ?? 0 };
  if (ctx.rounds) {
    const sessions = new Set();
    let answerTurns = 0;
    for (const round of ctx.rounds) for (const part of [round.user, round.assistant]) {
      if (!part) continue;
      const info = turnIndex.get(part.id);
      if (!info) continue;
      sessions.add(info.session);
      if (info.hasAnswer) answerTurns += 1;
    }
    const needed = q.answer_session_ids;
    result.anySession = needed.some((s) => sessions.has(s));
    result.allSessions = needed.every((s) => sessions.has(s));
    result.answerTurns = answerTurns;
    if (ctx.notes) { result.notes = ctx.notes.length; result.noteSessions = [...new Set(ctx.notes.map((n) => q.haystack_session_ids[n.conversationId - 1]))].filter((s) => needed.includes(s)).length; }
    result.totalAnswerTurns = [...turnIndex.values()].filter((t) => t.hasAnswer).length;
  } else if (method === "baseline") {
    result.anySession = q.answer_session_ids.some((s) => ctx.text.includes(s));
    result.fired = Boolean(ctx.text);
  }
  if (mode === "qa") {
    const date = q.question_date;
    let messages;
    if (method === "full") {
      const hay = q.haystack_sessions.map((s, i) => `### Session ${i + 1} — ${q.haystack_dates[i]}\n${s.map((t) => `${t.role}: ${t.content}`).join("\n")}`).join("\n\n");
      messages = [{ role: "system", content: `${SYSTEM}\n\nHere is the user's full chat history with you:\n\n${hay}` }, { role: "user", content: `(Current date: ${date})\n${q.question}` }];
    } else {
      messages = [{ role: "system", content: [SYSTEM, ctx.text, args.agentic ? memoryTools.MEMORY_TOOLS_GUIDE : ""].filter(Boolean).join("\n\n") }, { role: "user", content: q.question }];
    }
    if (args.agentic && ctx.input) {
      const trace = [];
      result.response = await agenticAnswer(messages, ctx.input, db, trace);
      result.tools = trace;
    } else {
      result.response = await limited(() => chat(messages));
    }
    const judgeKey = result.abs ? "abstention" : (JUDGE[q.question_type] ? q.question_type : "default");
    const verdict = await limited(() => chat([{ role: "user", content: JUDGE[judgeKey](q.question, q.answer, result.response) }], { model: args.judgeModel || MODEL }));
    result.correct = /\byes\b/i.test(verdict) && !/^\s*no\b/i.test(verdict);
    result.answer = q.answer;
  }
  db.close();
  return result;
}

const concurrency = Number(args.concurrency || (mode === "qa" ? 6 : 1));
const results = [];
let next = 0;
const outFile = args.out || null;
const done = new Set();
if (outFile && fs.existsSync(outFile) && args.resume) {
  for (const line of fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line); results.push(r); done.add(r.id);
  }
}
const queue = data.filter((q) => !done.has(q.question_id));
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < queue.length) {
    const q = queue[next++];
    try {
      const r = await runOne(q);
      results.push(r);
      if (outFile) fs.appendFileSync(outFile, JSON.stringify(r) + "\n");
      if (mode === "qa") process.stderr.write(`${results.length}/${data.length} ${r.correct ? "✓" : "✗"} ${r.type}${r.abs ? "/abs" : ""} ${q.question_id}\n`);
    } catch (error) {
      process.stderr.write(`ERR ${q.question_id}: ${error.message}\n`);
    }
  }
}));

// Report.
const groups = new Map();
for (const r of results) {
  for (const key of ["ALL", r.abs ? "abstention" : r.type]) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
}
const pct = (n, d) => d ? (100 * n / d).toFixed(1) + "%" : "-";
console.log(`mode=${mode} method=${method} model=${MODEL} n=${results.length} ${args.expand ? "+expand" : ""}`);
for (const [key, list] of [...groups.entries()].sort()) {
  const nonAbs = list.filter((r) => !r.abs);
  const line = [key.padEnd(26), `n=${String(list.length).padStart(3)}`];
  if (nonAbs.some((r) => r.anySession !== undefined)) {
    line.push(`R@any=${pct(nonAbs.filter((r) => r.anySession).length, nonAbs.length)}`);
    if (nonAbs.some((r) => r.allSessions !== undefined)) line.push(`R@all=${pct(nonAbs.filter((r) => r.allSessions).length, nonAbs.length)}`);
  }
  if (list.some((r) => r.correct !== undefined)) line.push(`QA=${pct(list.filter((r) => r.correct).length, list.length)}`);
  line.push(`ctx≈${Math.round(list.reduce((s, r) => s + r.contextChars, 0) / list.length)}ch`);
  line.push(`t≈${Math.round(list.reduce((s, r) => s + r.retrievalMs, 0) / list.length)}ms`);
  console.log(line.join("  "));
}
