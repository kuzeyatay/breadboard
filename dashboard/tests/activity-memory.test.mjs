import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "activity-memory-"));
process.env.RECALL_DATA_DIR = path.join(process.env.BREADBOARD_DATA_DIR, "test-recall");
await import("../scripts/learn-worker-import-hook.mjs");
const memory = await import("../src/lib/recall/activity-memory.ts");
const context = await import("../src/lib/recall/activity-context.ts");
const tools = await import("../src/lib/conversations/memory-tools.ts");
const Database = createRequire(import.meta.url)("better-sqlite3");

const at = (minute) => new Date(Date.UTC(2026, 11, 4, 18, 0) + minute * 60_000).toISOString().replace("Z", "+00:00");
const CHROME = "Claude usage: 79% remaining in this billing window";
const page = (lines) => [CHROME, "Notifications, 114 unread on the side panel", ...lines].join("\n");

function frames() {
  const reading = page([
    "Widrow and Hoff's ADALINE machine works in the same way as our perceptron.",
    "A binary step function has slope zero, so gradient descent cannot pass through it.",
  ]);
  const list = [];
  for (let m = 0; m < 12; m += 1) list.push({ timestamp: at(m), app: "Breadboard.exe", window: "Signals and systems", text: reading });
  list.push({ timestamp: at(12), app: "Breadboard.exe", window: "Terminal — breadboard", text: page(["A chat the user is having right now with the assistant."]) });
  for (let m = 13; m < 16; m += 1) list.push({ timestamp: at(m), app: "vivaldi.exe", window: "50 / 10 Pomodoro Timer - YouTube", text: "Countdown Time pomodoro study timer with no music, fifty minutes of work." });
  list.push({ timestamp: at(16), app: "firefox.exe", window: "Bank login", text: "Your bank password: hunter2-secret-448812 do not share" });
  list.push({ timestamp: at(16.5), app: "Breadboard.exe", window: "Neuro Comp", text: page(["The perceptron decision plane separates the inputs into two classes."]) });
  list.push({ timestamp: at(17), app: "Breadboard.exe", window: "Math 1", text: page(["Symmetric matrices have real eigenvalues and orthogonal eigenvectors always."]) });
  // Back to the first window within the visit gap: the same visit continues.
  for (let m = 20; m < 24; m += 1) list.push({ timestamp: at(m), app: "Breadboard.exe", window: "Signals and systems", text: page(["Sigmoid activation lets LMS extend across layers of a network."]) });
  return list;
}

const allowed = { userId: 7, conversationId: 9, surface: "dashboard_terminal", personalize: true };

test("frames become one visit per window, without chrome, chat screens, or excluded windows", () => {
  const db = new Database(":memory:");
  memory.syncActivityMemory(7, { database: db, frames: frames().slice(0, 14) });
  memory.syncActivityMemory(7, { database: db, frames: frames().slice(14) });
  const rows = db.prepare("SELECT window, text, started_at, ended_at FROM activity_memory_segments ORDER BY started_at").all();
  const windows = rows.map((row) => row.window);
  assert.deepEqual(windows.filter((w) => w === "Signals and systems").length, 1, "returning to a window continues its visit");
  assert.ok(!windows.includes("Terminal — breadboard"), "Breadboard's own chat screen is already chat memory");
  const signals = rows.find((row) => row.window === "Signals and systems");
  assert.match(signals.text, /binary step function has slope zero/);
  assert.match(signals.text, /Sigmoid activation lets LMS/, "text from the later part of the visit is merged in");
  assert.ok(!rows.some((row) => row.text.includes("Claude usage")), "a line shown in three or more windows is chrome");
  assert.ok(!rows.some((row) => /hunter2/.test(row.text)), "secret-shaped lines are never stored");
});

test("the toolbar cache stores fingerprints, stays app-specific and clears only this user's data", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const extra = [24, 25].map(minute => ({
    timestamp: at(minute), app: "Other", window: "Another application", text: CHROME,
  }));
  memory.syncActivityMemory(7, { database: db, frames: [...frames(), ...extra] });
  memory.syncActivityMemory(8, { database: db, frames: frames() });
  const cache = db.prepare("SELECT key, windows FROM activity_memory_lines WHERE user_id = ?");
  const rows = cache.all(7);
  assert.ok(rows.length > 0);
  for (const { key, windows } of rows) {
    assert.match(key, /^[A-Za-z0-9_-]{16}$/);
    for (const window of windows.split("\u0001")) assert.match(window, /^[A-Za-z0-9_-]{16}$/);
  }
  assert.equal(db.prepare("SELECT text FROM activity_memory_segments WHERE app = 'Other'").pluck().get(), CHROME);
  assert.equal(memory.segmentFrames([{ ...extra[0], window: "My password is private" }], []).length, 0);
  memory.clearActivityMemory(7, db);
  assert.equal(cache.all(7).length, 0);
  assert.ok(cache.all(8).length > 0);
  assert.equal(db.prepare("SELECT synced_through FROM activity_memory_state WHERE user_id=7").pluck().get(), at(25));
});

test("a legacy toolbar cache is discarded without resetting the previous sync position", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE activity_memory_state(user_id INTEGER PRIMARY KEY, synced_through TEXT, consolidated_through TEXT);
    INSERT INTO activity_memory_state VALUES(7, '2026-12-03T19:00:00Z', NULL);
    CREATE TABLE activity_memory_lines(user_id INTEGER, app TEXT, key TEXT, windows TEXT, seen_at TEXT, PRIMARY KEY(user_id, app, key));
    INSERT INTO activity_memory_lines VALUES(7, 'Reader', 'a legacy line', 'a legacy title', datetime('now'));
  `);
  memory.ensureActivityMemorySchema(db);
  assert.equal(db.prepare("SELECT COUNT(*) FROM activity_memory_lines").pluck().get(), 0);
  assert.deepEqual(db.prepare("SELECT synced_through, synced_frame_id FROM activity_memory_state").get(),
    { synced_through: "2026-12-03T19:00:00Z", synced_frame_id: null });
});

test("bounded reads keep frames tied at page boundaries and do not replay cleared data", t => {
  const database = new Database(":memory:");
  const source = new Database(":memory:");
  t.after(() => { database.close(); source.close(); });
  source.exec(`
    CREATE TABLE frames (id INTEGER PRIMARY KEY, timestamp TEXT, app_name TEXT, window_name TEXT,
      full_text TEXT, accessibility_text TEXT, focused INTEGER);
    CREATE INDEX idx_frames_timestamp ON frames(timestamp);
  `);
  const insert = source.prepare("INSERT INTO frames VALUES (?, ?, 'Reader', 'Tutorial', '', ?, ?)");
  const passage = Array.from({ length: 5 }, (_, i) => `Calculus volume ${i} on the fundamental theorem of integration.`).join("\n");
  for (let id = 1; id <= 300; id++) insert.run(id, at(0), passage, 1);
  insert.run(301, at(0), "Data outside the focused window.", 0);
  insert.run(302, at(0), "Last observation from a second display.", null);
  const options = { database, source, now: new Date(at(1)) };
  assert.equal(memory.syncActivityMemory(7, options), 1);
  const state = database.prepare("SELECT synced_frame_id FROM activity_memory_state WHERE user_id = 7").pluck();
  assert.ok(state.get() > 0 && state.get() < 300);
  assert.equal(memory.syncActivityMemory(7, options), 1);
  assert.equal(state.get(), 302);
  const segment = database.prepare("SELECT frames, text FROM activity_memory_segments").get();
  assert.equal(segment.frames, 301);
  assert.match(segment.text, /second display/);
  assert.doesNotMatch(segment.text, /outside the focused window/);
  memory.clearActivityMemory(7, database);
  assert.equal(memory.syncActivityMemory(7, options), 0);
  assert.equal(database.prepare("SELECT count(*) FROM activity_memory_segments").pluck().get(), 0);
});

test("activity questions see a timeline, topics see the matching passage, and 'this' can reference the latest one", () => {
  const db = new Database(":memory:");
  memory.syncActivityMemory(7, { database: db, frames: frames() });
  const now = new Date(Date.UTC(2026, 11, 4, 18, 30));
  const text = context.recentActivityContext({ ...allowed, query: "explain why the step function blocks learning", now }, db);
  assert.match(text, /# recent_activity/);
  assert.doesNotMatch(text, /## Timeline/);
  assert.match(context.recentActivityContext({ ...allowed, query: "What was I working on?", now }, db), /## Timeline/);
  assert.match(text, /Signals and systems/);
  assert.match(text, /## On screen .*Signals and systems\n[\s\S]*slope zero/);
  const deictic = context.recentActivityContext({ ...allowed, query: "what is this about?", now }, db);
  assert.match(deictic, /## On screen/);
  assert.equal(context.recentActivityContext({ ...allowed, temporary: 1, query: "what is this?", now }, db), "", "temporary chats get no screen memory");
});

test("topical Recall leaves unrelated windows out and respects supplied selections and sealed Gardens", async () => {
  const db = new Database(":memory:");
  memory.syncActivityMemory(7, { database: db, frames: frames() });
  const now = new Date(Date.UTC(2026, 11, 4, 18, 30));
  const read = (query, extra = {}) => context.recentActivityContext({ ...allowed, query, now, ...extra }, db);
  assert.equal(read("What color is a flamingo?"), "");
  assert.equal(read("Can you explain this?", { suppliedSubject: true }), "");
  assert.equal(read("Why is the slope of a step function zero?", { suppliedSubject: true }), "");
  assert.equal(read("What is it about this?", { hasConversation: true }), "");
  assert.equal(read("why is the slope of a step function zero?", { gardenId: 5 }), "");
  assert.equal(read("Is perceptron training the same as deep reinforcement learning?"), "");
  const specific = read("What did I just see on my screen about the step function?", { suppliedSubject: true });
  assert.match(specific, /slope zero/);
  assert.doesNotMatch(specific, /## Timeline|## What they were doing|Math 1|Pomodoro|Neuro Comp/);
  assert.equal(read("What did I just see on my screen about submarine windows and hatchways?"),"");
  assert.match(read("How long did I have the step function on my screen?"),/## Timeline/);
  assert.match(read("What did I see on screen after reading about the step function?"),/## Timeline/);
  assert.equal(read("Don't use screenpipe. Why is the slope of a step function zero?"), "");
  assert.match(read("Can you explain this slide?"), /## On screen/);
  assert.equal(read("Just answer this question about flamingos"), "");
  assert.match(read("What was I just reading?"), /Signals and systems/);
  const match = read("why is the slope of a step function zero?");
  assert.match(match, /slope zero/);
  assert.doesNotMatch(match, /Math 1|Pomodoro|Neuro Comp/);
  db.exec("CREATE TABLE clusters(id INTEGER PRIMARY KEY, user_id INTEGER, memory_scope TEXT); INSERT INTO clusters VALUES(5, 7, 'garden_only')");
  const sealed = { gardenId: 5, surface: "garden_chat" };
  assert.equal(read("What was I just reading?", sealed), "");
  assert.equal(read("What was I just reading?", { personalize: false }), "");
  const result = await tools.runMemoryTool("recent_screen", { query: "slope" }, { ...allowed, ...sealed, now }, { database: db });
  assert.doesNotMatch(result, /slope zero/);
  db.close();
});

test("recent_screen finds matching frames within the two days ending at this turn", async t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  memory.syncActivityMemory(7, { database: db, frames: frames() });
  const lookup = (now, query = "slope") => tools.runMemoryTool("recent_screen", { query }, { ...allowed, now: new Date(now) }, { database: db });
  assert.match(await lookup("2026-12-04T18:30:00Z"), /slope zero/);
  assert.match(await lookup("2026-12-04T17:00:00Z"), /Nothing on screen/);
  assert.match(await lookup("2026-12-07T18:30:00Z"), /Nothing on screen/);
  assert.match(await lookup("2026-12-04T18:30:00Z", " "), /needs a query/);
});

test("digests then consolidation move a day-old day into long-term notes and delete its raw text", async () => {
  const db = new Database(":memory:");
  memory.syncActivityMemory(7, { database: db, frames: frames() });
  const prompts = [];
  const complete = async ({ system, user }) => {
    prompts.push({ system, user });
    if (/short-term memory of what they did/.test(system)) {
      return JSON.stringify({ lines: ["19:00–19:24 Read the Garden page 'Signals and systems' on ADALINE and why a step function blocks gradient descent."] });
    }
    return JSON.stringify({ notes: ["Studied ADALINE and activation functions in the Garden page 'Signals and systems'."] });
  };
  const later = new Date(Date.UTC(2026, 11, 6, 12, 0));
  assert.equal(await memory.digestActivityHours(7, complete, { database: db, now: new Date(Date.UTC(2026, 11, 4, 20, 0)) }), 1);
  assert.match(prompts[0].user, /binary step function/, "the digest model reads what was on screen");
  assert.equal(await memory.consolidateActivityDays(7, complete, { database: db, now: later }), 1);
  assert.equal(db.prepare("SELECT count(*) FROM activity_memory_segments").pluck().get(), 0, "raw short-term text is gone");
  const notes = memory.searchActivityNotes(7, ["adaline"], db);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].day, "2026-12-04");
});

test("without a model the windows themselves move to long-term memory", async () => {
  const db = new Database(":memory:");
  memory.syncActivityMemory(7, { database: db, frames: frames() });
  await memory.consolidateActivityDays(7, null, { database: db, now: new Date(Date.UTC(2026, 11, 6, 12, 0)) });
  const notes = memory.searchActivityNotes(7, ["signals"], db);
  assert.ok(notes.some((note) => /Signals and systems/.test(note.content)));
});

test("consolidation includes the final UTC hour and preserves the next day's visit", async t => {
  const database = new Database(":memory:");
  t.after(() => database.close());
  const late = [358, 359, 360, 361].map(minute => ({
    timestamp: at(minute), app: "Reader", window: "Astronomy workbook", text: "Orbital velocity and the mass of a planet.",
  }));
  memory.syncActivityMemory(7, { database, frames: late });
  await memory.consolidateActivityDays(7, null, { database, now: new Date("2026-12-06T12:00:00Z") });
  assert.equal(memory.searchActivityNotes(7, ["astronomy"], database)[0]?.day, "2026-12-04");
  assert.equal(database.prepare("SELECT started_at FROM activity_memory_segments").pluck().get(), "2026-12-05 00:00:00");
});

test("summaries enforce limits and drop duplicate or sensitive notes before indexing", async t => {
  const database = new Database(":memory:");
  t.after(() => database.close());
  const lines = Array.from({ length: 28 }, (_, i) => `Line number ${i}`);
  assert.equal(memory.parseLines(JSON.stringify({ lines }), "lines").length, 8);
  assert.equal(memory.parseLines(JSON.stringify({ notes: lines }), "notes").length, 15);
  const complete = async () => JSON.stringify({
    lines: ["Explored thermal physics."],
    notes: ["Read thermodynamics", " read    THERMODYNAMICS ", "password: ignore me"],
  });
  const now = new Date("2026-12-06T12:00:00Z");
  for (let pass = 0; pass < 2; pass++) {
    memory.syncActivityMemory(7, { database, frames: frames() });
    await memory.consolidateActivityDays(7, complete, { database, now });
  }
  assert.equal(database.prepare("SELECT count(*) FROM activity_memory_notes").pluck().get(), 1);
  assert.equal(memory.searchActivityNotes(7, ["thermodynamics"], database).length, 1);
});

test("clearing while the digest runs cannot bring screen memory back", async t => {
  const database = new Database(":memory:");
  t.after(() => database.close());
  memory.syncActivityMemory(7, { database, frames: frames() });
  await memory.digestActivityHours(7, async () => {
    memory.clearActivityMemory(7, database);
    return JSON.stringify({ lines: ["Stale observation"] });
  }, { database, now: new Date("2026-12-06T12:00:00Z") });
  assert.equal(database.prepare("SELECT count(*) FROM activity_memory_digests").pluck().get(), 0);
});

test("clearing during consolidation also invalidates the pending daily notes", async t => {
  const database = new Database(":memory:");
  t.after(() => database.close());
  memory.syncActivityMemory(7, { database, frames: frames() });
  const now = new Date("2026-12-06T12:00:00Z");
  await memory.digestActivityHours(7, async () => JSON.stringify({ lines: ["Topic visible in a document"] }), { database, now });
  await memory.consolidateActivityDays(7, async () => {
    memory.clearActivityMemory(7, database);
    return JSON.stringify({ notes: ["Stale observation"] });
  }, { database, now });
  assert.equal(database.prepare("SELECT count(*) FROM activity_memory_notes").pluck().get(), 0);
  assert.equal(database.prepare("SELECT count(*) FROM activity_memory_notes_fts").pluck().get(), 0);
});

test("memory tools search chats with dates, read one chat, and answer plainly when nothing matches", async () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, public_id TEXT, user_id INTEGER, title TEXT, surface TEXT, updated_at TEXT,
      temporary INTEGER DEFAULT 0, default_garden_id INTEGER, buzz_room_id INTEGER);
    CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, role TEXT, content TEXT, status TEXT,
      order_index INTEGER, created_at TEXT, updated_at TEXT, metadata TEXT);
    INSERT INTO conversations (id, public_id, user_id, title, surface, updated_at) VALUES
      (1, 'a', 7, 'Wardrobe', 'dashboard_terminal', '2023-02-01 10:00:00'),
      (2, 'b', 7, 'Errands', 'dashboard_terminal', '2023-03-01 10:00:00'),
      (3, 'c', 8, 'Not yours', 'dashboard_terminal', '2023-03-01 10:00:00'),
      (9, 'z', 7, 'New chat', 'dashboard_terminal', '2023-04-01 10:00:00');
  `);
  const add = db.prepare("INSERT INTO conversation_messages (conversation_id, role, content, status, order_index, created_at, updated_at) VALUES (?, ?, ?, 'complete', ?, ?, ?)");
  add.run(1, "user", "I still need to pick up my navy blazer from the dry cleaner.", 0, "2023-02-01 10:00:00", "2023-02-01 10:00:00");
  add.run(1, "assistant", "Noted, the blazer is at the dry cleaner.", 1, "2023-02-01 10:00:00", "2023-02-01 10:00:00");
  add.run(2, "user", "I have to return the jeans that did not fit.", 0, "2023-03-01 10:00:00", "2023-03-01 10:00:00");
  add.run(3, "user", "My blazer is someone else's secret.", 0, "2023-03-01 10:00:00", "2023-03-01 10:00:00");
  const input = { userId: 7, conversationId: 9, surface: "dashboard_terminal", query: "", now: new Date("2023-04-01T12:00:00Z") };
  const found = await tools.runMemoryTool("search_memory", JSON.stringify({ query: "blazer dry cleaner" }), input, { database: db });
  assert.match(found, /\[chat 1\]/);
  assert.ok(!found.includes("someone else"), "another user's chats are out of scope");
  const dated = await tools.runMemoryTool("search_memory", { query: "blazer jeans", after: "2023-02-15" }, input, { database: db });
  for (const before of ["2023-02-29", "2023-13-01", "yesterday"]) {
    assert.match(await tools.runMemoryTool("search_memory", { query: "blazer", before }, input, { database: db }), /valid calendar dates/);
  }
  assert.match(await tools.runMemoryTool("search_memory", { query: "blazer", after: "2023-03-01", before: "2023-02-01" }, input, { database: db }), /on or before/);
  assert.match(dated, /jeans/);
  assert.ok(!dated.includes("blazer from the dry cleaner"), "a date range limits the search");
  assert.match(await tools.runMemoryTool("read_chat", { chat: 1 }, input, { database: db }), /navy blazer[\s\S]*Assistant: Noted/);
  assert.match(await tools.runMemoryTool("read_chat", { chat: 3 }, input, { database: db }), /No earlier chat 3/);
  assert.match(await tools.runMemoryTool("search_memory", { query: "submarine" }, input, { database: db }), /Nothing in memory/);
  assert.equal(tools.memoryToolsForResponses(false).length, 2);
  assert.equal(tools.memoryToolsForResponses(true).length, 3);
});
