import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { idleBackgroundResult, readIdleBackgroundResult } from "../src/lib/background-work-check.ts";
import { ReviewStore } from "../src/lib/review/store.ts";
import { openRuntimeSqliteDatabase } from "../src/lib/runtime-sqlite-database.ts";
import { executeRuntimeV2BackgroundRequest } from "../scripts/runtime-v2-background-executor.mjs";

const hasBackgroundWork = (db, op, now) => idleBackgroundResult(db, op, now) === null;
const backgroundTickIsEmpty = op => readIdleBackgroundResult(op) !== null;

const schema = `
  CREATE TABLE scheduled_chat_jobs(enabled INTEGER, next_run_at TEXT, lease_expires_at TEXT);
  CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, role TEXT, updated_at TEXT, metadata TEXT,
    client_message_id TEXT, conversation_id INTEGER DEFAULT 1, order_index INTEGER, content TEXT DEFAULT '');
  CREATE TABLE storage_message_payloads(message_id INTEGER, field TEXT);
  CREATE TABLE review_user_settings(user_id INTEGER, channel TEXT, send_hour INTEGER);
  CREATE TABLE review_gardens(user_id INTEGER, enabled INTEGER, garden_slug TEXT);
  CREATE TABLE review_cards(user_id INTEGER, garden_slug TEXT, suspended INTEGER, due TEXT);
  CREATE TABLE calendar_collections(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, caldav_url TEXT,
    caldav_username TEXT, last_synced_at TEXT, caldav_failures INTEGER DEFAULT 0, caldav_lease_until TEXT);
  CREATE TABLE calendar_events(user_id INTEGER, calendar_id INTEGER, remote_dirty INTEGER);
  CREATE TABLE calendar_remote_tombstones(user_id INTEGER, calendar_id INTEGER);
  CREATE TABLE whatsapp_settings(owner_user_id INTEGER, linked_number TEXT);
  CREATE TABLE telegram_settings(owner_user_id INTEGER, bot_id TEXT);
`;

test("eligibility leaves claims to the scheduler and checks hand-backs even with no jobs", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(schema);
  const now = new Date("2026-01-01T10:00:00Z");
  const work = () => hasBackgroundWork(db, "scheduled-chats", now);
  const at = delta => new Date(+now + delta).toISOString();
  const add = db.prepare("INSERT INTO scheduled_chat_jobs VALUES (?, ?, ?)");
  add.run(0, at(-500), null);
  add.run(1, at(1), null);
  add.run(1, at(-1), at(1));
  assert.equal(work(), false);
  add.run(1, at(0), at(0));
  assert.equal(work(), true);
  assert.equal(work(), true);
  db.exec("DELETE FROM scheduled_chat_jobs");
  const delegate = db.prepare(`INSERT INTO conversation_messages(id, role, updated_at, metadata) VALUES (?, ?, datetime('now', ?), ?)`);
  delegate.run(1, "user", "-1 hour", '{"delegatedAgentRun":true}');
  delegate.run(2, "assistant", "-3 days", '{"delegatedAgentRun":true}');
  delegate.run(3, "assistant", "-1 hour", '{}');
  assert.equal(work(), false);
  db.exec("INSERT INTO storage_message_payloads VALUES (3,'metadata')");
  assert.equal(work(), true);
  db.exec("DELETE FROM storage_message_payloads");
  delegate.run(4, "assistant", "-1 minute", '{"delegatedAgentRun":true}');
  assert.equal(work(), true);
});

test("only a same-conversation durable receipt can skip a delegation, never a running agent", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(schema);
  const work = () => hasBackgroundWork(db, "scheduled-chats", new Date());
  const insert = db.prepare(`INSERT INTO conversation_messages
    (id, conversation_id, order_index, client_message_id, role, content, metadata, updated_at)
    VALUES (@id, @conversation, @id, @client, @role, @content, @metadata, datetime('now', @age))`);
  const worker = { id: 1, conversation: 7, client: "job.7:a", role: "assistant", content: "", age: "-1 hour",
    metadata: '{"delegatedAgentRun":true,"externalAgentOutcome":"completed"}' };
  const receipt = { ...worker, id: 2, role: "user", client: "returned", content: "<!-- agent-launch-result:job.7:a -->", metadata: null };
  insert.run(worker);
  insert.run({ ...receipt, conversation: 6 });
  assert.equal(work(), true);
  db.exec("UPDATE conversation_messages SET conversation_id=7 WHERE id=2");
  assert.equal(work(), false);
  insert.run({ ...worker, id: 3, client: "other", metadata: '{"externalAgentOutcome":"running"}', age: "-5 days" });
  assert.equal(work(), true);
  db.exec("DELETE FROM conversation_messages WHERE id=3");
  insert.run({ ...worker, id: 3, client: "unclaimed", age: "-3 days" });
  assert.equal(work(), true);
  db.exec("DELETE FROM conversation_messages WHERE id=3");
  for (const [id, field] of [[1, "metadata"], [2, "content"]]) {
    db.prepare("INSERT INTO storage_message_payloads VALUES (?, ?)").run(id, field);
    assert.equal(work(), true);
    db.exec("DELETE FROM storage_message_payloads");
  }
  for (let id = 3; id <= 500; id++) insert.run({ ...receipt, id, client: String(id), content: "Ordinary message" });
  assert.equal(work(), false);
  insert.run({ ...receipt, id: 501, client: "last", content: "Next message" });
  assert.equal(work(), true);
});

test("linked calendars, enabled reviews and either messaging channel run the original worker", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(schema);
  const work = op => hasBackgroundWork(db, op, new Date());
  db.exec(`
    INSERT INTO review_user_settings VALUES (1, 'off', 0), (2, 'telegram', 0);
    INSERT INTO review_gardens VALUES (1, 1, 'a'), (2, 0, 'a');
    INSERT INTO review_cards VALUES (2, 'a', 0, '2000-01-01');
    INSERT INTO calendar_collections(caldav_url) VALUES (NULL);
    INSERT INTO whatsapp_settings VALUES (NULL, '123');
    INSERT INTO telegram_settings VALUES (1, NULL);
  `);
  for (const op of ["review-scheduler", "caldav-sync", "calendar-reminders"]) assert.equal(work(op), false);
  db.exec(`
    UPDATE review_gardens SET enabled = 1;
    INSERT INTO calendar_collections(user_id, caldav_url) VALUES (1, 'https://example.test');
    UPDATE telegram_settings SET bot_id = '1';
  `);
  for (const op of ["review-scheduler", "caldav-sync", "calendar-reminders"]) assert.equal(work(op), true);
  db.exec("DELETE FROM telegram_settings; UPDATE whatsapp_settings SET owner_user_id = 1");
  assert.equal(work("calendar-reminders"), true);
});

test("the read-only check keeps the review hour, CalDAV deadlines, pending deletions and backoff", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const previous = process.env.BREADBOARD_CALDAV_SYNC_INTERVAL_MS;
  process.env.BREADBOARD_CALDAV_SYNC_INTERVAL_MS = "180000";
  t.after(() => {
    if (previous == null) delete process.env.BREADBOARD_CALDAV_SYNC_INTERVAL_MS;
    else process.env.BREADBOARD_CALDAV_SYNC_INTERVAL_MS = previous;
  });
  db.exec(schema);
  db.exec(`
    INSERT INTO review_user_settings VALUES (1, 'telegram', 9);
    INSERT INTO review_gardens VALUES (1, 1, 'a');
    INSERT INTO review_cards VALUES (1, 'a', 0, '2000-01-01');
    INSERT INTO calendar_collections(id, user_id, caldav_url, last_synced_at)
      VALUES (1, 1, 'https://calendar.test', '2026-01-02T09:00:00Z');
    INSERT INTO calendar_events VALUES (2, 1, 1), (1, 2, 1);
  `);
  assert.equal(hasBackgroundWork(db, "review-scheduler", new Date(2026, 0, 2, 8, 59)), false);
  assert.equal(hasBackgroundWork(db, "review-scheduler", new Date(2026, 0, 2, 9)), true);
  const due = seconds => hasBackgroundWork(db, "caldav-sync", new Date(Date.parse("2026-01-02T09:00:00Z") + seconds * 1000));
  assert.equal(due(179), false);
  assert.equal(due(180), true);
  db.exec("INSERT INTO calendar_events VALUES (1, 1, 1)");
  assert.equal(due(59), false);
  assert.equal(due(60), true);
  db.exec("DELETE FROM calendar_events; INSERT INTO calendar_remote_tombstones VALUES (1, 1)");
  assert.equal(due(60), true);
  db.exec("UPDATE calendar_collections SET caldav_failures=1");
  assert.equal(due(359), false);
  assert.equal(due(360), true);
  db.exec("UPDATE calendar_collections SET last_synced_at='broken'");
  assert.equal(due(1), true);
});

test("idle reviews count recipients exactly and defer to the store at the first due millisecond", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2),(3),(4)");
  const store = new ReviewStore(db);
  const now = new Date(2026, 0, 2, 9);
  db.exec(`
    INSERT INTO review_user_settings(user_id, channel, send_hour) VALUES
      (1,'telegram',9), (2,'whatsapp',7), (3,'off',0), (4,'telegram',10);
    INSERT INTO review_gardens(user_id,garden_slug,enabled) VALUES
      (1,'a',1), (1,'b',1), (1,'c',0), (2,'c',1), (3,'a',1), (4,'a',1);
    INSERT INTO review_cards(user_id,garden_slug,page_slug,question,answer,suspended,due) VALUES
      (1,'a','held','q','a',1,'2000'), (1,'c','disabled','q','a',0,'2000'),
      (3,'a','off','q','a',0,'2000'), (4,'a','later','q','a',0,'2000');
  `);
  db.prepare(`INSERT INTO review_cards(user_id,garden_slug,page_slug,question,answer,due)
    VALUES (1,'b','new','q','a',?)`).run(new Date(+now + 1).toISOString());
  for (const delta of [-1, 0, 1, 2]) {
    const time = new Date(+now + delta);
    const users = store.usersWithDelivery().filter(user => user.sendHour <= time.getHours());
    const due = users.some(user => store.due(user.userId, {limit:1, now:time}).length > 0);
    const result = idleBackgroundResult(db, "review-scheduler", time);
    assert.deepEqual(result, due ? null : { operation: "review-scheduler", considered: users.length, sent: 0 });
    assert.equal(due, delta >= 1);
  }
});

test("a negative worker probe is read-only and never suppresses schema repair or cancellation", async t => {
  const root = mkdtempSync(join(tmpdir(), "bb-check-work-"));
  const old = process.env.BREADBOARD_DATA_DIR;
  process.env.BREADBOARD_DATA_DIR = root;
  t.after(() => {
    if (old == null) delete process.env.BREADBOARD_DATA_DIR;
    else process.env.BREADBOARD_DATA_DIR = old;
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, "database");
  mkdirSync(dir);
  const file = join(dir, "brain.db");
  assert.equal(backgroundTickIsEmpty("scheduled-chats"), false);
  assert.equal(existsSync(file), false);
  const db = new Database(file);
  try {
    assert.equal(backgroundTickIsEmpty("review-scheduler"), false);
    db.exec(schema);
    const read = openRuntimeSqliteDatabase({ authorityRoot: dir, filename: "brain.db", candidate: file, readOnly: true });
    try { assert.throws(() => read.exec("DROP TABLE review_gardens"), /readonly/i); }
    finally { read.close(); }
    const version = db.pragma("data_version", { simple: true });
    for (const [operation, empty] of Object.entries({
      "scheduled-chats": { dispatched: 0, handedBack: 0 },
      "review-scheduler": { considered: 0, sent: 0 },
      "caldav-sync": { considered: 0, synced: 0, failed: 0, leased: 0 },
      "calendar-reminders": { recipients: 0, delivered: 0, failed: 0, errors: [] },
    })) {
      assert.equal(backgroundTickIsEmpty(operation), true);
      const opts = {
        sourceRoot: join(import.meta.dirname, "../src"),
        request: { protocolVersion: 1, operation },
        executionScope: { userId: null, gardenId: null, conversationId: null },
      };
      assert.deepEqual(await executeRuntimeV2BackgroundRequest(opts), { operation, ...empty });
      const stop = new AbortController();
      const starting = executeRuntimeV2BackgroundRequest({ ...opts, signal: stop.signal });
      stop.abort();
      await assert.rejects(starting, { name: "AbortError" });
    }
    assert.equal(db.pragma("data_version", { simple: true }), version);
    db.exec("INSERT INTO conversation_messages(id, role, updated_at, metadata) VALUES (1,'assistant',datetime('now'),'bad json')");
    assert.equal(backgroundTickIsEmpty("scheduled-chats"), false);
    db.exec("BEGIN EXCLUSIVE");
    try { assert.equal(backgroundTickIsEmpty("review-scheduler"), false); }
    finally { db.exec("ROLLBACK"); }
  } finally { db.close(); }
});
