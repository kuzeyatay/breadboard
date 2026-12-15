// Time the actual inbox and unread queries on two owners. The rollout
// switch affects compilation of the SQL only. Never read a profile database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import {
  chatNotificationMessageId, dismissChatNotifications, ensureChatNotificationSchema,
  listPendingChatNotifications, listUnreadChatMessages,
} from "../src/lib/chat-notifications/store.ts";

const output = process.argv[2];
assert(output && process.argv.length <= 4 && ["--aa", "--ab", "--default"].includes(process.argv[3]));
const mode = process.argv[3];

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    INSERT INTO users VALUES (1), (2);
    CREATE TABLE clusters (id INTEGER PRIMARY KEY, slug TEXT NOT NULL);
    INSERT INTO clusters VALUES (7, 'private-demo');
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, public_id TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL, title TEXT NOT NULL, surface TEXT NOT NULL, default_garden_id INTEGER,
      legacy_chat_session_id INTEGER, temporary INTEGER DEFAULT 0, buzz_room_id INTEGER, origin_label TEXT);
    INSERT INTO conversations (id, public_id, user_id, title, surface, default_garden_id, legacy_chat_session_id)
      VALUES (1, 'a', 1, 'Test', 'dashboard_terminal', NULL, NULL),
             (2, 'b', 2, 'Other', 'garden_chat', 7, 11);
    CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL,
      client_message_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
      metadata TEXT, updated_at TEXT NOT NULL);
  `);
  ensureChatNotificationSchema(db);
  for (const owner of [1, 2]) {
    assert.equal(listPendingChatNotifications(db, owner).length, 0);
    assert.equal(listUnreadChatMessages(db, owner).length, 0);
  }
  return db;
}

function read(db, owner) {
  return [listPendingChatNotifications(db, owner), listUnreadChatMessages(db, owner)];
}

function batch(arm, occupied) {
  if (!arm || mode === "--aa") process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS = "0";
  else if (mode === "--ab") process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS = "1";
  else delete process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS;
  const db = fixture();
  try {
    if (occupied) {
      const insert = db.prepare(`INSERT INTO conversation_messages
        (id,conversation_id,client_message_id,role,content,status,updated_at,metadata)
        VALUES (?,?,?,'assistant',?,'complete','2026-02-02 09:00:00','{}')`);
      for (let id = 1; id <= 24; id++) insert.run(id, 1 + (id % 2), "msg-" + id, "Test " + id);
      for (const owner of [1, 2]) {
        const [pending, unread] = read(db, owner);
        assert.equal(pending.length, 12);
        assert.equal(unread.length, 12);
        assert.equal(dismissChatNotifications(db, owner,
          pending.slice(0, 10).map(row => chatNotificationMessageId(row.id))), 10);
        assert.equal(read(db, owner)[0].length, 2);
      }
    }
    const hash = createHash("sha256");
    for (let i = 0; i < 10; i++) read(db, i % 2 + 1);
    const times = [];
    const cpu = process.cpuUsage(), start = performance.now();
    for (let i = 0; i < 260; i++) {
      const begin = performance.now();
      const value = read(db, i % 2 + 1);
      times.push(performance.now() - begin);
      hash.update(JSON.stringify(value));
    }
    const elapsed = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    times.sort((a, b) => a - b);
    return { arm: arm ? "trial" : "control", occupied, digest: hash.digest("hex"), polls: times.length,
      cpuMs: (user + system) / 1000, elapsedMs: +elapsed.toFixed(3),
      p50Ms: +times[129].toFixed(4), p95Ms: +times[246].toFixed(4) };
  } finally { db.close(); }
}

const pairs = [];
for (const occupied of [false, true]) {
  for (const arm of [false, true]) batch(arm, occupied);
  for (let i = 0; i < 6; i++) {
    const pair = [batch(i % 2 === 0, occupied), batch(i % 2 !== 0, occupied)];
    assert.equal(pair[0].digest, pair[1].digest);
    pairs.push(pair);
  }
}
writeFileSync(output, JSON.stringify({ mode, node: process.version, pairs }, null, 2) + "\n", { flag: "wx" });
for (const occupied of [false, true]) for (const arm of ["control", "trial"]) {
  const rows = pairs.flat().filter(row => row.occupied === occupied && row.arm === arm);
  const median = key => {
    const values = rows.map(r => r[key]).sort((a, b) => a - b);
    return +((values[2] + values[3]) / 2).toFixed(4);
  };
  console.log(occupied ? "partial" : "idle", arm, ...["cpuMs", "elapsedMs", "p50Ms", "p95Ms"].map(median));
}
