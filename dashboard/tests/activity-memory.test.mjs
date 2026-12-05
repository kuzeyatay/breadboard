import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "activity-memory-"));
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

test("a turn sees a timeline and the on-screen passage that matches, or the latest one for 'this'", () => {
  const db = new Database(":memory:");
  memory.syncActivityMemory(7, { database: db, frames: frames() });
  const now = new Date(Date.UTC(2026, 11, 4, 18, 30));
  const text = context.recentActivityContext({ ...allowed, query: "explain why the step function blocks learning", now }, db);
  assert.match(text, /# recent_activity/);
  assert.match(text, /## Timeline/);
  assert.match(text, /Signals and systems/);
  assert.match(text, /## On screen .*Signals and systems\n[\s\S]*slope zero/);
  const deictic = context.recentActivityContext({ ...allowed, query: "what is this about?", now }, db);
  assert.match(deictic, /## On screen/);
  assert.equal(context.recentActivityContext({ ...allowed, temporary: 1, query: "what is this?", now }, db), "", "temporary chats get no screen memory");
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
  assert.match(dated, /jeans/);
  assert.ok(!dated.includes("blazer from the dry cleaner"), "a date range limits the search");
  assert.match(await tools.runMemoryTool("read_chat", { chat: 1 }, input, { database: db }), /navy blazer[\s\S]*Assistant: Noted/);
  assert.match(await tools.runMemoryTool("read_chat", { chat: 3 }, input, { database: db }), /No earlier chat 3/);
  assert.match(await tools.runMemoryTool("search_memory", { query: "submarine" }, input, { database: db }), /Nothing in memory/);
  assert.equal(tools.memoryToolsForResponses(false).length, 2);
  assert.equal(tools.memoryToolsForResponses(true).length, 3);
});
