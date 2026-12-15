import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "history-recall-"));
await import("../scripts/learn-worker-import-hook.mjs");
const recall = await import("../src/lib/conversations/history-recall.ts");
const notes = await import("../src/lib/conversations/history-notes.ts");
const Database = createRequire(import.meta.url)("better-sqlite3");

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE clusters (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, memory_scope TEXT);
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, public_id TEXT, user_id INTEGER, title TEXT, surface TEXT, updated_at TEXT,
      temporary INTEGER DEFAULT 0, default_garden_id INTEGER, buzz_room_id INTEGER);
    CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, role TEXT, content TEXT, status TEXT,
      order_index INTEGER, created_at TEXT, updated_at TEXT, metadata TEXT);
    INSERT INTO clusters VALUES (1, 7, 'Diary', 'garden_only');
    INSERT INTO conversations (id, public_id, user_id, title, surface, updated_at, temporary, default_garden_id) VALUES
      (1, 'a', 7, 'Camping gear', 'dashboard_terminal', '2023-05-01 10:00:00', 0, NULL),
      (2, 'b', 7, 'Snack ideas', 'dashboard_terminal', '2023-05-20 10:00:00', 0, NULL),
      (3, 'c', 7, 'Scratch', 'dashboard_terminal', '2023-05-21 10:00:00', 1, NULL),
      (4, 'd', 8, 'Someone else', 'dashboard_terminal', '2023-05-21 10:00:00', 0, NULL),
      (5, 'e', 7, 'Diary', 'garden_chat', '2023-05-22 10:00:00', 0, 1),
      (9, 'z', 7, 'New chat', 'dashboard_terminal', '2023-05-30 10:00:00', 0, NULL);
  `);
  const add = db.prepare("INSERT INTO conversation_messages (conversation_id, role, content, status, order_index, created_at, updated_at) VALUES (?, ?, ?, 'complete', ?, ?, ?)");
  const long = "Can you recommend a lightweight tent and a sleeping bag rated to freezing? ".repeat(30);
  add.run(1, "user", `${long} By the way, I just got back from a solo trip to Yosemite and I finally bought my first stand mixer.`, 0, "2023-05-01 10:00:00", "2023-05-01 10:00:00");
  add.run(1, "assistant", "For a lightweight tent, look at the Big Agnes Copper Spur.", 1, "2023-05-01 10:00:00", "2023-05-01 10:00:00");
  add.run(2, "user", "I need healthy snack ideas. I did the Walk for Hunger charity event today with my colleagues.", 0, "2023-05-20 10:00:00", "2023-05-20 10:00:00");
  add.run(2, "assistant", "Try roasted chickpeas and hummus with carrots.", 1, "2023-05-20 10:00:00", "2023-05-20 10:00:00");
  add.run(3, "user", "My stand mixer is a secret temporary thing.", 0, "2023-05-21 10:00:00", "2023-05-21 10:00:00");
  add.run(4, "user", "My stand mixer is someone else's.", 0, "2023-05-21 10:00:00", "2023-05-21 10:00:00");
  add.run(5, "user", "Diary: my stand mixer broke and I cried.", 0, "2023-05-22 10:00:00", "2023-05-22 10:00:00");
  return db;
}

const ask = (db, query, extra = {}) => recall.recallHistory({
  userId: 7, conversationId: 9, query, surface: "dashboard_terminal", now: new Date("2023-05-30T12:00:00Z"), ...extra,
}, { database: db });

test("ordinary explanations avoid automatic history, while personal and explicit queries retain it", async () => {
  const db = fixture();
  const input = { userId: 7, conversationId: 9, surface: "dashboard_terminal" };
  let calls = 0;
  const run = query => recall.recallConversationHistory({ ...input, query }, {
    database: db, vectors: false, expand: async () => { calls++; return ["mixer"]; },
  });
  assert.equal(await run("Can you explain this to me?"), "");
  assert.equal(await run("How can I integrate a polynomial?"), "");
  assert.match(await run("What is my stand mixer?"), /stand mixer/);
  assert.equal(calls, 0);
  assert.match(await run("Which kitchen appliance is mine?"), /stand mixer/);
  assert.equal(calls, 1, "an ambiguous missed lookup still gets a synonym search");
  assert.equal(recall.automaticHistoryMode("How many tents have I bought in total?"), "broad");
  assert.equal(recall.automaticHistoryMode("What did we decide about the campsite?"), "broad");
  assert.equal(recall.automaticHistoryMode("Write me a short story about being alive for one day."), "none");
  assert.equal(recall.automaticHistoryMode("Could you draft me a thank-you note?"), "none");
  assert.equal(recall.automaticHistoryMode("Write me a story based on our previous chat."), "broad");
  assert.notEqual(recall.automaticHistoryMode("Write me a verse about my dog."), "none");
  db.close();
});

test("updates and negations survive deduplication and same-chat date changes stay visible", async () => {
  const db = fixture();
  const add = db.prepare("INSERT INTO conversation_messages(conversation_id, role, content, status, order_index, created_at) VALUES (2, 'user', ?, 'complete', ?, ?)");
  add.run("The retreat budget is 100 euros.", 2, "2023-05-21 08:00:00");
  add.run("The retreat budget is 180 euros.", 4, "2023-05-25 08:00:00");
  const { rounds } = await ask(db, "What is my retreat budget?");
  const text = recall.renderHistoryRecall(rounds, new Date("2023-05-30"));
  assert.match(text, /2023-05-21[\s\S]*100 euros[\s\S]*2023-05-25[\s\S]*180 euros/);
  assert.equal(recall.repeats("I want reminders", "I do not want reminders"), false);
  assert.equal(recall.repeats("Call John next week", "Call Anne next week"), false);
  db.close();
});

test("an aside at the end of a long message about something else is found and kept in the excerpt", async () => {
  const db = fixture();
  const { rounds } = await ask(db, "When did I buy my stand mixer?");
  const text = recall.renderHistoryRecall(rounds, new Date("2023-05-30T12:00:00Z"));
  assert.match(text, /# from_earlier_chats/);
  assert.match(text, /Today is 2023-05-30 \(Tue\)/);
  assert.match(text, /### Chat "Camping gear" — 2023-05-01 \(Mon\)/);
  assert.match(text, /bought my first stand mixer/);
});

test("temporary chats, other users' chats and sealed Gardens never reach recall", async () => {
  const db = fixture();
  const { rounds } = await ask(db, "What happened to my stand mixer?");
  const ids = new Set(rounds.map((round) => round.conversationId));
  assert.ok(!ids.has(3), "temporary chat");
  assert.ok(!ids.has(4), "another user's chat");
  assert.ok(!ids.has(5), "garden-only Garden from outside it");
  // Inside the sealed Garden, its own chat is readable and nothing else is.
  const inside = await ask(db, "What happened to my stand mixer?", { gardenId: 1, surface: "garden_chat" });
  assert.deepEqual([...new Set(inside.rounds.map((round) => round.conversationId))], [5]);
});

test("a relative date reads that span even when the words do not match", async () => {
  const db = fixture();
  const window = recall.requestTimeWindow("What did I participate in ten days ago?", new Date("2023-05-30T12:00:00Z"));
  assert.ok(window.from <= new Date("2023-05-20T00:00:00Z") && window.to > new Date("2023-05-20T23:00:00Z"));
  const { rounds } = await ask(db, "What did I participate in ten days ago?");
  assert.ok(rounds.some((round) => /Walk for Hunger/.test(round.user?.content ?? "")));
});

test("only personal requests are recalled into a turn", async () => {
  const db = fixture();
  const input = { userId: 7, conversationId: 9, surface: "dashboard_terminal", now: new Date("2023-05-30T12:00:00Z") };
  assert.equal(await recall.recallConversationHistory({ ...input, query: "Explain how a stand mixer motor works." }, { database: db }), "");
  assert.match(await recall.recallConversationHistory({ ...input, query: "Which stand mixer did I buy?" }, { database: db }), /stand mixer/);
  assert.equal(await recall.recallConversationHistory({ ...input, query: "Which stand mixer did I buy?", temporary: true }, { database: db }), "");
  assert.equal(await recall.recallConversationHistory({ ...input, query: "Which stand mixer did I buy?", personalize: false }, { database: db }), "");
});

test("dated notes are written from new messages, searched, and point recall at their source", async () => {
  const db = fixture();
  const calls = [];
  const complete = async ({ user }) => {
    calls.push(user);
    return JSON.stringify({
      summary: "You asked for camping gear; we picked a tent.",
      notes: [{ date: "2023-05-01", text: "User bought their first stand mixer.", source: 1 },
        { date: null, text: "My password is hunter2", source: 1 }],
    });
  };
  assert.equal(await notes.updateHistoryNotes(1, { database: db, complete }), 1, "secret-shaped note dropped");
  assert.equal(notes.readChatSummary(1, db), "You asked for camping gear; we picked a tent.");
  // Nothing new: no second call.
  assert.equal(await notes.updateHistoryNotes(1, { database: db, complete }), 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\[1\] 2023-05-01 PERSON: .*stand mixer/);
  const got = await ask(db, "kitchen appliance purchase mixer");
  assert.equal(got.notes.length, 1);
  const text = recall.renderHistoryRecall(got.rounds, new Date("2023-05-30T12:00:00Z"), got.notes);
  assert.match(text, /## Dated notes from earlier chats[\s\S]*- 2023-05-01 \(Mon\): User bought their first stand mixer\. \(chat "Camping gear"\)/);
  // A temporary chat is never noted.
  assert.equal(await notes.updateHistoryNotes(3, { database: db, complete }), 0);
  assert.equal(calls.length, 1);
});

test("search_memory keeps dated notes, screen summaries and their source messages within the requested days", async t => {
  const { runMemoryTool } = await import("../src/lib/conversations/memory-tools.ts");
  const { ensureActivityMemorySchema } = await import("../src/lib/recall/activity-memory.ts");
  const db = fixture();
  t.after(() => db.close());
  const complete = async () => JSON.stringify({ summary: "Camping", notes: [
    { date: "2023-04-30", text: "User packed the tent.", source: 1 },
    { date: "2023-05-01", text: "User bought the tent.", source: 1 },
  ] });
  await notes.updateHistoryNotes(1, { database: db, complete });
  ensureActivityMemorySchema(db);
  db.exec(`
    UPDATE conversation_messages SET created_at = '2023-05-02 00:00:00'
      WHERE conversation_id = 1 AND role = 'assistant';
    INSERT INTO activity_memory_notes (user_id, day, content) VALUES
      (7, '2023-04-30', 'Read a tent review.'),
      (7, '2023-05-01', 'Watched a tent video.');
    INSERT INTO activity_memory_notes_fts (rowid, content) SELECT id, content FROM activity_memory_notes;
  `);
  const lookup = (day) => runMemoryTool("search_memory", { query: "tent", after: day, before: day },
    { userId: 7, conversationId: 9, surface: "dashboard_terminal", query: "" }, { database: db, vectors: false });
  const earlier = await lookup("2023-04-30");
  assert.match(earlier, /packed the tent/);
  assert.match(earlier, /tent review/);
  assert.doesNotMatch(earlier, /bought the tent|tent video|lightweight tent/);
  const later = await lookup("2023-05-01");
  assert.match(later, /bought the tent/);
  assert.match(later, /tent video/);
  assert.match(later, /lightweight tent/);
  assert.doesNotMatch(later, /packed the tent|tent review|Big Agnes/);
  assert.match(await lookup("2023-04-28"), /Nothing in memory/);
});

test("clearing a chat's notes keeps them from being rebuilt from the same messages", async () => {
  const db = fixture();
  const complete = async () => JSON.stringify({ summary: "S", notes: [{ date: null, text: "User likes tents.", source: 1 }] });
  await notes.updateHistoryNotes(1, { database: db, complete });
  assert.equal(notes.readChatSummary(2, db), null, "never read");
  notes.clearHistoryNotes(1, db);
  assert.equal(notes.readChatSummary(1, db), "");
  assert.equal(await notes.updateHistoryNotes(1, { database: db, complete }), 0);
  assert.equal((await ask(db, "kitchen appliance purchase mixer")).notes.length, 0);
});

test("the excerpt of a long message keeps both the question's words and the closing aside", () => {
  const body = `${"I am planning a long hike in the Alps next summer and need boots. ".repeat(40)}By the way, my sister Emma graduated yesterday.`;
  const cut = recall.excerpt(body, ["emma", "graduated"], 1_000);
  assert.ok(cut.length <= 1_010);
  assert.match(cut, /Emma graduated yesterday/);
});

test("the notes response parser tolerates prose around the JSON and rejects junk", () => {
  assert.equal(notes.parseNotesResponse("nothing here"), null);
  const parsed = notes.parseNotesResponse('Sure!\n{"summary":"  A  chat. ","notes":[{"date":"2023-13","text":"User has 2 cats.","source":2},{"text":5}]}');
  assert.deepEqual(parsed, { summary: "A chat.", notes: [{ date: null, text: "User has 2 cats.", source: 2 }] });
});

test("a completed turn notes its chat, then backfills older chats with unnoted user messages", async () => {
  const db = fixture();
  notes.ensureHistoryNotesSchema(db);
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(/Chat title: (.*)/.exec(body.messages[1].content)[1]);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"S","notes":[]}' } }] }), { status: 200 });
  };
  try {
    notes.scheduleHistoryNotes(2, db);
    for (let i = 0; i < 100 && seen.length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    globalThis.fetch = original;
  }
  // This chat first, then the other noteable chats of the same user; never the
  // temporary chat (3) or another user's (4).
  assert.equal(seen[0], "Snack ideas");
  assert.deepEqual(new Set(seen.slice(1)), new Set(["Camping gear", "Diary"]));
});

test("deleting a chat removes its indexed text and notes", async () => {
  const db = fixture();
  await ask(db, "my stand mixer");
  const complete = async () => JSON.stringify({ summary: "S", notes: [{ date: null, text: "User owns a stand mixer.", source: 1 }] });
  await notes.updateHistoryNotes(1, { database: db, complete });
  const deleted = db.prepare("SELECT id FROM conversation_messages WHERE conversation_id = 1").pluck().all();
  db.prepare("DELETE FROM conversation_messages WHERE conversation_id = 1").run();
  db.prepare("DELETE FROM conversations WHERE id = 1").run();
  assert.equal(recall.purgeHistoryIndex(db), 2);
  assert.equal(notes.purgeHistoryNotes(db), 1);
  const left = db.prepare(`SELECT count(*) FROM conversation_history_fts WHERE rowid IN (${deleted.join(",")})`).pluck().get();
  assert.equal(left, 0, "the deleted chat's text is gone from the index");
  assert.equal(db.prepare("SELECT count(*) FROM conversation_history_notes_fts").pluck().get(), 0);
  assert.equal((await ask(db, "kitchen mixer")).notes.length, 0);
});

test("looking at a chat with nothing to note leaves no state behind", async () => {
  const db = fixture();
  db.prepare("INSERT INTO conversations (id, public_id, user_id, title, surface, updated_at) VALUES (40, 'q', 7, 'Only a reply', 'dashboard_terminal', '2023-05-01')").run();
  db.prepare("INSERT INTO conversation_messages (conversation_id, role, content, status, order_index, created_at, updated_at) VALUES (40, 'assistant', 'Hello!', 'complete', 0, '2023-05-01', '2023-05-01')").run();
  let calls = 0;
  assert.equal(await notes.updateHistoryNotes(40, { database: db, complete: async () => { calls += 1; return "{}"; } }), 0);
  assert.equal(calls, 0);
  assert.equal(notes.readChatSummary(40, db), null, "still unread, so the hover card can fall back");
  // A failed call writes nothing either.
  assert.equal(await notes.updateHistoryNotes(1, { database: db, complete: async () => { throw new Error("down"); } }), 0);
  assert.equal(notes.readChatSummary(1, db), null);
});

test("a command repeated across many chats takes one slot, not all of them", async () => {
  const db = fixture();
  const add = db.prepare("INSERT INTO conversation_messages (conversation_id, role, content, status, order_index, created_at, updated_at) VALUES (?, ?, ?, 'complete', ?, ?, ?)");
  const conv = db.prepare("INSERT INTO conversations (id, public_id, user_id, title, surface, updated_at) VALUES (?, ?, 7, ?, 'dashboard_terminal', '2023-05-10')");
  for (let i = 0; i < 12; i += 1) {
    conv.run(100 + i, `m${i}`, `Mute ${i}`);
    add.run(100 + i, "user", i % 2 ? "mute my pc" : "please mute my pc", 0, "2023-05-10 10:00:00", "2023-05-10 10:00:00");
  }
  conv.run(200, "pc", "Building a PC");
  add.run(200, "user", "My PC is a custom build with a Ryzen 7 7800X3D and an RTX 4070, which I use for gaming and CAD.", 0, "2023-04-01 10:00:00", "2023-04-01 10:00:00");
  const { rounds } = await ask(db, "What kind of PC do I have?");
  const mutes = rounds.filter((round) => /mute/.test(round.user?.content ?? ""));
  assert.ok(mutes.length <= 1, `repeats collapsed (${mutes.length})`);
  assert.ok(rounds.some((round) => /Ryzen 7 7800X3D/.test(round.user?.content ?? "")));
  assert.equal(recall.repeats("mute my pc", "Mute my PC!"), true);
  assert.equal(recall.repeats("mute my pc", "My PC has a Ryzen 7 and an RTX 4070 for CAD work"), false);
});

test("meaning search finds a message that shares no words with the question, inside the same privacy rules", async () => {
  const vectors = await import("../src/lib/conversations/history-vectors.ts");
  const db = fixture();
  // A fake model: one axis per topic, so "exercise" sits next to "Walk for Hunger".
  const topics = [/walk|exercise|workout|run/i, /tent|camp/i, /snack|chickpea/i, /mixer/i];
  const embed = async (texts) => texts.map((text) => topics.map((pattern) => (pattern.test(text) ? 1 : 0)).concat(0.01));
  assert.equal(await vectors.fillHistoryVectors(7, { database: db, embed, model: "fake", limit: 100, kinds: ["note", "message"] }), 5);
  assert.equal(await vectors.fillHistoryVectors(7, { database: db, embed, model: "fake", limit: 100, kinds: ["note", "message"] }), 0);
  const options = { database: db, embed };
  const near = await vectors.vectorHistorySearch(7, "What exercise did I do?", { ...options, model: "fake" });
  assert.equal(db.prepare("SELECT content FROM conversation_messages WHERE id = ?").pluck().get(near.message[0]).includes("Walk for Hunger"), true);
  // Temporary chats are never embedded; other users' rows are not read.
  const embedded = db.prepare("SELECT item_id FROM conversation_history_vectors WHERE kind = 'message'").pluck().all();
  assert.equal(embedded.some((id) => [5, 6].includes(id)), false);
  // Deleted messages lose their vectors.
  db.prepare("DELETE FROM conversation_messages WHERE id = 3").run();
  assert.equal(vectors.purgeHistoryVectors(db), 1);
});

test("a dated note close in meaning reaches recall even when no word matches", async () => {
  const vectors = await import("../src/lib/conversations/history-vectors.ts");
  const db = fixture();
  notes.ensureHistoryNotesSchema(db);
  db.prepare("INSERT INTO conversation_history_notes (user_id, conversation_id, source_message_id, said_at, event_date, content) VALUES (7, 2, 3, '2023-05-20', '2023-05-20', 'User did the Walk for Hunger charity event with colleagues.')").run();
  const topics = [/walk|exercise|workout|run/i, /tent|camp/i, /snack|chickpea/i, /mixer/i];
  const embed = async (texts) => texts.map((text) => topics.map((pattern) => (pattern.test(text) ? 1 : 0)).concat(0.01));
  await vectors.fillHistoryVectors(7, { database: db, embed, limit: 100, kinds: ["note", "message"] });
  const found = await recall.recallHistory({
    userId: 7, conversationId: 9, query: "What exercise did I do?", surface: "dashboard_terminal", now: new Date("2023-05-30T12:00:00Z"),
  }, { database: db, embed });
  assert.equal(found.notes.some((note) => note.content.includes("Walk for Hunger")), true);
  assert.equal(found.rounds.some((round) => round.user?.content.includes("Walk for Hunger")), true);
  const without = await recall.recallHistory({
    userId: 7, conversationId: 9, query: "What exercise did I do?", surface: "dashboard_terminal", now: new Date("2023-05-30T12:00:00Z"),
  }, { database: db, vectors: false });
  assert.equal(without.notes.length, 0);
});
