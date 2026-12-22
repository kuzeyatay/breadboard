import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { seedLegacySchema } from "./helpers/legacy-chat-schema.mjs";
import { ensureConversationSchema } from "../src/lib/conversations/schema.ts";
import { compressMessageField, ensureChatPayloadSchema, flushConversationReads } from "../src/lib/storage/chat-payloads.ts";

import {
  chatNotificationHref,
  chatNotificationTargetKey,
  isChatNotificationRecord,
  isChatNotificationTarget,
  queueChatNotificationReply,
  sameChatNotificationTarget,
  sendChatNotificationReply,
  takeChatNotificationReply,
} from "../src/lib/chat-notification-inbox.ts";
import { resolveNotificationReply } from "../src/lib/chat-notifications/reply.ts";
import { invalidateChatPoll, pendingChatPoll, unreadChatPoll, unreadInboxPoll } from "../src/lib/chat-notifications/poll.ts";
import { assistantHandoffContent } from "../src/lib/hermes/assistant-visible-content.ts";
import {
  chatNotificationMessageId,
  chatNotificationDeliveryId,
  dismissChatNotifications,
  dismissChatNotificationsForTarget,
  ensureChatNotificationBaseline,
  ensureChatNotificationSchema,
  listPendingChatNotifications,
  listRecentChatNotifications,
  MAX_PENDING_CHAT_NOTIFICATIONS,
  listUnreadChatMessages,
  readUnreadInbox,
  markUnreadChatMessagesSeen,
  resolveViewedChatMessages,
} from "../src/lib/chat-notifications/store.ts";

const source = (relative) =>
  fs.readFileSync(new URL(relative, import.meta.url), "utf8");

class MemoryStorage {
  values = new Map();

  getItem(key) {
    return this.values.get(key) ?? null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

const gardenTarget = {
  surface: "garden_chat",
  gardenSlug: "breadboard-dev",
  chatId: "42",
};
const otherGardenTarget = {
  surface: "garden_chat",
  gardenSlug: "another-garden",
  chatId: "42",
};
const terminalTarget = {
  surface: "dashboard_terminal",
  chatId: "conv_example123",
};

test("notification targets distinguish Gardens and Terminal chats", () => {
  assert.equal(
    chatNotificationTargetKey(gardenTarget),
    "garden_chat:breadboard-dev:42",
  );
  assert.equal(
    chatNotificationTargetKey(terminalTarget),
    "dashboard_terminal:conv_example123",
  );
  assert.equal(sameChatNotificationTarget(gardenTarget, gardenTarget), true);
  assert.equal(
    sameChatNotificationTarget(gardenTarget, otherGardenTarget),
    false,
  );
  assert.equal(isChatNotificationTarget(gardenTarget), true);
  assert.equal(isChatNotificationTarget(terminalTarget), true);
  assert.equal(
    isChatNotificationTarget({ surface: "garden_chat", chatId: "42" }),
    false,
  );
  assert.equal(isChatNotificationTarget({ surface: "quartz_ai", chatId: "1" }), false);
  assert.equal(
    isChatNotificationRecord({
      id: "msg_1",
      title: "Response ready",
      type: "success",
      response: "Done.",
      chatTitle: "A chat",
      target: terminalTarget,
      updatedAt: "2026-08-30 10:00:00",
    }),
    true,
  );
  assert.equal(isChatNotificationRecord({ id: "msg_1" }), false);
});

test("notification links open the exact originating chat", () => {
  assert.equal(
    chatNotificationHref(gardenTarget),
    "/gardens/breadboard-dev?chat=42",
  );
  assert.equal(
    chatNotificationHref(terminalTarget),
    "/terminal?terminalChat=conv_example123",
  );
});

test("notice ids map back to message rows and reject anything else", () => {
  assert.equal(chatNotificationMessageId("msg_91"), 91);
  assert.equal(chatNotificationMessageId(" msg_7 "), 7);
  assert.equal(chatNotificationMessageId("msg_0"), null);
  assert.equal(chatNotificationMessageId("91"), null);
  assert.equal(chatNotificationMessageId("msg_1 OR 1=1"), null);
});

test("a cross-route reply is consumed only by its destination chat", () => {
  const storage = new MemoryStorage();
  queueChatNotificationReply(storage, gardenTarget, "  Follow up here  ");

  assert.equal(takeChatNotificationReply(storage, terminalTarget), null);
  assert.equal(
    takeChatNotificationReply(storage, gardenTarget),
    "Follow up here",
  );
  assert.equal(takeChatNotificationReply(storage, gardenTarget), null);
});

test("a notification reply posts to the background endpoint without navigation", async (context) => {
  let request = null;
  context.mock.method(globalThis, "fetch", async (url, init) => {
    request = { url, init };
    return Response.json({ accepted: true }, { status: 202 });
  });

  await sendChatNotificationReply(gardenTarget, "Follow up here");

  assert.equal(request.url, "/api/chat-notifications/reply");
  assert.equal(request.init.method, "POST");
  assert.deepEqual(JSON.parse(request.init.body), {
    target: gardenTarget,
    message: "Follow up here",
  });
});

test("background replies resolve only chats owned by the caller", () => {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE clusters (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      slug TEXT NOT NULL
    );
    CREATE TABLE chat_sessions (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      conversation_id INTEGER
    );
    CREATE TABLE conversations (
      id INTEGER PRIMARY KEY,
      public_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      surface TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      default_garden_id INTEGER,
      active_agency_agent_slug TEXT,
      scheduled_chat_job_id INTEGER,
      hook_id TEXT,
      legacy_chat_session_id INTEGER,
      legacy_runtime_session_id INTEGER,
      next_order_index INTEGER NOT NULL DEFAULT 0,
      pinned_at TEXT,
      highlight TEXT,
      temporary INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO clusters(id, user_id, slug) VALUES
      (7, 1, 'breadboard-dev'),
      (8, 2, 'foreign-garden');
    INSERT INTO conversations(
      id, public_id, user_id, title, surface, scope_kind, default_garden_id,
      legacy_chat_session_id, created_at, updated_at
    ) VALUES
      (11, 'conv_example123', 1, 'Terminal', 'dashboard_terminal', 'global', NULL, NULL, 'now', 'now'),
      (12, 'conv_garden', 1, 'Garden', 'garden_chat', 'garden', 7, 42, 'now', 'now'),
      (13, 'conv_foreign', 2, 'Foreign', 'garden_chat', 'garden', 8, 43, 'now', 'now');
    INSERT INTO chat_sessions(id, user_id, conversation_id) VALUES
      (42, 1, 12),
      (43, 2, 13);
  `);

  assert.equal(
    resolveNotificationReply(terminalTarget, 1, database).conversation.public_id,
    "conv_example123",
  );
  assert.deepEqual(resolveNotificationReply(gardenTarget, 1, database), {
    conversation: database.prepare("SELECT * FROM conversations WHERE id = 12").get(),
    activeGardenSlug: "breadboard-dev",
  });
  assert.throws(
    () => resolveNotificationReply(otherGardenTarget, 1, database),
    /Conversation not found/,
  );
  assert.throws(
    () =>
      resolveNotificationReply(
        { surface: "garden_chat", gardenSlug: "foreign-garden", chatId: "43" },
        1,
        database,
      ),
    /Conversation not found/,
  );
  database.close();
});

function notificationDatabase() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE clusters (id INTEGER PRIMARY KEY, slug TEXT NOT NULL);
    CREATE TABLE conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      surface TEXT NOT NULL,
      default_garden_id INTEGER,
      legacy_chat_session_id INTEGER,
      temporary INTEGER NOT NULL DEFAULT 0,
      buzz_room_id INTEGER,
      origin_label TEXT
    );
    CREATE TABLE conversation_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      client_message_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      metadata TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE VIEW conversation_message_reads AS SELECT * FROM conversation_messages;
    INSERT INTO users (id) VALUES (1), (2);
    INSERT INTO clusters (id, slug) VALUES (5, 'breadboard-dev');
    INSERT INTO conversations
      (id, public_id, user_id, title, surface, default_garden_id, legacy_chat_session_id)
    VALUES
      (10, 'conv_terminal', 1, 'Terminal chat', 'dashboard_terminal', NULL, NULL),
      (11, 'conv_garden', 1, 'Garden chat', 'garden_chat', 5, 42),
      (12, 'conv_temporary', 1, 'Off the record', 'dashboard_terminal', NULL, NULL),
      (13, 'conv_other_user', 2, 'Someone else', 'dashboard_terminal', NULL, NULL),
      (14, 'conv_telegram', 1, 'Renamed Telegram chat', 'dashboard_terminal', NULL, NULL),
      (15, 'conv_voice', 1, 'News briefing', 'dashboard_terminal', NULL, NULL);
    UPDATE conversations SET temporary = 1 WHERE id = 12;
    UPDATE conversations SET origin_label = 'Voice' WHERE id = 15;
  `);
  ensureChatNotificationSchema(db);
  return db;
}

function addAnswer(
  db,
  conversationId,
  content,
  updatedAt,
  status = "complete",
  metadata = null,
  clientMessageId = null,
) {
  return Number(
    db.prepare(`
      INSERT INTO conversation_messages
        (conversation_id, client_message_id, role, content, status, updated_at, metadata)
      VALUES (?, ?, 'assistant', ?, ?, ?, ?)
    `).run(
      conversationId,
      clientMessageId,
      content,
      status,
      updatedAt,
      metadata,
    ).lastInsertRowid,
  );
}

test("Bread's discoveries and morning briefs never borrow the previous question in the toast or history", (t) => {
  const db = notificationDatabase();
  t.after(() => db.close());
  ensureChatNotificationBaseline(db, 1);
  db.exec(`
    UPDATE conversations SET title = 'Bread', origin_label = 'Primary' WHERE id = 10;
    INSERT INTO conversation_messages (conversation_id, role, content, status, updated_at)
    VALUES (10, 'user', 'How do I export a poster?', 'complete', '2026-12-10 15:00:00');
  `);
  const reply = addAnswer(db, 10, "Choose Export.", "2026-12-10 15:00:01");
  const tip = addAnswer(db, 10, "The studio just opened a new slot.", "2026-12-10 16:00:00", "complete", '{"initiativeFindingId":42}');
  const brief = addAnswer(db, 10, "Your train leaves at 10.", "2026-12-11 08:00:00", "complete", '{"initiativeBrief":true}');
  for (const list of [listPendingChatNotifications, listRecentChatNotifications]) {
    const records = new Map(list(db, 1).map(record => [record.id, record]));
    assert.equal(records.get(`msg_${reply}`).chatTitle, "Bread");
    assert.equal(records.get(`msg_${reply}`).taskPrompt, "How do I export a poster?");
    for (const id of [tip, brief]) {
      const notice = records.get(`msg_${id}`);
      assert.equal(notice.chatTitle, "Bread");
      assert.equal(notice.taskPrompt, undefined);
      assert.equal(notice.target.chatId, "conv_terminal");
    }
  }
});

test("an interactive answer is announced only once its companion settles, even across a reload", (t) => {
  const db = notificationDatabase();
  t.after(() => db.close());
  ensureChatNotificationBaseline(db, 1);
  listUnreadChatMessages(db, 1);
  const phase = status => JSON.stringify({ interactiveAnswer: { status, kind: "view" } });
  const now = db.prepare("SELECT datetime('now') AS at").get().at;
  const id = addAnswer(db, 10, "A saved answer", now, "complete", phase("routing"));
  const update = db.prepare("UPDATE conversation_messages SET metadata = ? WHERE id = ?");
  for (const status of ["routing", "waiting", "generating"]) {
    update.run(phase(status), id);
    assert.deepEqual(listPendingChatNotifications(db, 1), []);
    assert.deepEqual(listRecentChatNotifications(db, 1), []);
    assert.deepEqual(listUnreadChatMessages(db, 1), []);
    dismissChatNotificationsForTarget(db, 1, { surface: "dashboard_terminal", chatId: "conv_terminal" });
  }
  for (const status of ["ready", "none", "failed"]) {
    update.run(phase(status), id);
    assert.deepEqual(listPendingChatNotifications(db, 1).map(item => item.id), [`msg_${id}`]);
  }
  const stale = db.prepare("SELECT datetime('now', '-1 hour') AS at").get().at;
  addAnswer(db, 11, "Worker stopped", stale, "complete", phase("generating"));
  addAnswer(db, 11, "Run failed", now, "failed", phase("waiting"));
  assert.equal(listPendingChatNotifications(db, 1).length, 3);
});

test("notification polling and dismissal read identities without decoding stored tool results", (t) => {
  const db = notificationDatabase();
  t.after(() => db.close());
  db.exec("DROP VIEW conversation_message_reads; ALTER TABLE conversation_messages ADD COLUMN sources TEXT");
  ensureChatPayloadSchema(db);
  ensureChatNotificationBaseline(db, 1);
  listUnreadChatMessages(db, 1);
  const toolResults = ["notification-fixture:" + "x".repeat(128 * 1024)];
  const ids = [];
  for (let i = 0; i < 8; i++) {
    const binding = { requestId: "  request-" + i + "  " };
    const metadata = { toolResults, documentAssistant: { entryId: "entry-" + i },
      ...(i % 2 ? { toolCalls: { inlineSelection: binding } } : { inlineSelection: binding }) };
    ids.push(addAnswer(db, 11, "Answer " + i, "2026-09-01 09:00:00", "complete", JSON.stringify(metadata)));
  }
  // Packed metadata keeps these identity fields in the base row. Restoring
  // the full transcript payload to look up an id costs a decompression too.
  for (const id of ids.filter((_, index) => index % 2 === 1)) assert.ok(compressMessageField(db, id, "metadata") > 0);
  const parse = JSON.parse;
  let bytesParsed = 0;
  t.mock.method(JSON, "parse", (text, ...args) => {
    if (typeof text === "string" && text.includes("notification-fixture:")) bytesParsed += Buffer.byteLength(text);
    return parse(text, ...args);
  });
  assert.equal(listPendingChatNotifications(db, 1).length, ids.length);
  assert.equal(listRecentChatNotifications(db, 1).length, ids.length);
  assert.equal(listUnreadChatMessages(db, 1).length, ids.length);
  assert.deepEqual(resolveViewedChatMessages(db, 1, gardenTarget, ["entry:entry-1"]).ids, [ids[1]]);
  assert.equal(chatNotificationDeliveryId(db, 1, "msg_" + ids[1]), "conv_garden:inline-selection:request-1");
  assert.equal(dismissChatNotifications(db, 1, [ids[1]]), 1);
  assert.equal(bytesParsed, 0, "Bytes of unrelated tool results submitted to JSON.parse");
  flushConversationReads(db);
  assert.equal(db.prepare("SELECT count(*) FROM storage_conversation_activity").pluck().get(), 0);
  const restored = db.prepare("SELECT metadata FROM conversation_message_reads WHERE id = ?").pluck().get(ids[1]);
  assert.equal(parse(restored).toolResults[0], toolResults[0]);
  flushConversationReads(db);
  assert.equal(db.prepare("SELECT count(*) FROM storage_conversation_activity").pluck().get(), 1);
});

test("compiled inbox polls rebind each account and see new answers, schema and receipts immediately", t => {
  const saved = process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS;
  t.after(() => {
    if (saved === undefined) delete process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS;
    else process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS = saved;
  });
  const poll = (db, id) => [listPendingChatNotifications(db, id), listUnreadChatMessages(db, id)]
    .map(values => values.map(v => v.id));
  for (const mode of ["0", "1", undefined]) {
    if (mode === undefined) delete process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS;
    else process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS = mode;
    const db = notificationDatabase(), other = notificationDatabase();
    t.after(() => { db.close(); other.close(); });
    const prepare = db.prepare.bind(db);
    const polled = [];
    db.prepare = sql => {
      const statement = prepare(sql);
      if (sql.includes("LIMIT @candidateLimit") || sql.includes("@notificationAfterAt")) polled.push(statement);
      return statement;
    };
    for (const id of [1, 2]) assert.deepEqual(poll(db, id), [[], []]);
    const a = addAnswer(db, 10, "First", "2026-03-08 12:00:00");
    const b = addAnswer(db, 13, "Second", "2026-03-08 12:00:00");
    assert.deepEqual(poll(db, 2), [[`msg_${b}`], [`msg_${b}`]]);
    assert.deepEqual(poll(other, 1), [[], []]);
    db.exec("CREATE INDEX test_poll_owner ON conversations(user_id)");
    assert.deepEqual(poll(db, 1), [[`msg_${a}`], [`msg_${a}`]]);
    assert.equal(dismissChatNotifications(db, 1, [a]), 1);
    assert.deepEqual(poll(db, 1), [[], []]);
    assert.deepEqual(poll(db, 2), [[`msg_${b}`], [`msg_${b}`]]);
    assert.equal(polled.length, mode === "0" ? 12 : 2);
    // A nested reader cannot steal the cursor of an active iterator.
    const cursor = polled[0].iterate({ userId: 2, afterAt: "", afterId: 0, candidateLimit: 96 });
    try {
      assert.equal(cursor.next().value.message_id, b);
      assert.deepEqual(poll(db, 1), [[], []]);
      assert.equal(polled.length, mode === "0" ? 14 : 3);
    } finally { cursor.return(); }
    assert.deepEqual(poll(db, 2), [[`msg_${b}`], [`msg_${b}`]]);
    assert.equal(polled.length, mode === "0" ? 16 : 3);
  }
});

test("inbox range scans stay inside each chat with two independent cursors and a global scheduler index", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  seedLegacySchema(db);
  db.exec("INSERT INTO users VALUES (1, 'user', 'user@test.local', 'fixture')");
  ensureConversationSchema(db);
  db.exec(`
    ALTER TABLE conversations ADD COLUMN buzz_room_id INTEGER;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
    INSERT INTO conversations(public_id,user_id,title) SELECT 'a'||i,1,'test' FROM n;
    UPDATE conversations SET origin_label='Voice' WHERE id=2;
    INSERT INTO conversation_messages(conversation_id,client_message_id,role,surface,content,status,order_index,updated_at)
    VALUES (1,'a','assistant','dashboard_terminal','Old','complete',0,'2026-03-08 12:00:00'),
           (1,'b','assistant','dashboard_terminal','New','complete',1,'2026-03-08 12:00:00'),
           (2,'c','assistant','dashboard_terminal','Voice','complete',0,'2026-03-08 12:00:01');
    INSERT INTO chat_notification_baselines(user_id,updated_at,message_id) VALUES(1,'2026-03-08 12:00:00',1);
    INSERT INTO chat_unread_baselines(user_id,updated_at,message_id) VALUES(1,'2026-03-08 12:00:01',3);
  `);
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = sql => {
    if (sql.includes("WITH candidates")) {
      const unread = sql.includes("@notificationAfterAt");
      const params = { userId: 1, afterAt: "", afterId: 0,
        ...(unread ? { notificationAfterAt: "", notificationAfterId: 0 } : { candidateLimit: 96 }) };
      plans.push(prepare("EXPLAIN QUERY PLAN " + sql).all(params).map(row => row.detail));
    }
    return prepare(sql);
  };
  const ids = rows => rows.map(row => row.id);
  assert.deepEqual(ids(listPendingChatNotifications(db, 1)), ["msg_2"]);
  assert.deepEqual(ids(listUnreadChatMessages(db, 1)), ["msg_2"]);
  assert.equal(plans.length, 2);
  for (const plan of plans) {
    assert.match(plan.join("\n"), /SEARCH m USING COVERING INDEX .*conversation_id=.*updated_at/);
  }
  db.exec(`
    UPDATE chat_notification_baselines SET updated_at='2026-03-08 12:00:01', message_id=3;
    UPDATE chat_unread_baselines SET updated_at='2026-03-08 12:00:00', message_id=1;
  `);
  assert.deepEqual(ids(listPendingChatNotifications(db, 1)), []);
  assert.deepEqual(ids(listUnreadChatMessages(db, 1)), ["msg_2", "msg_3"]);
});

test("a newest-first poll skips hidden turns before limiting and leaves phone delivery oldest first", t => {
  const db = notificationDatabase();
  t.after(() => db.close());
  ensureChatNotificationBaseline(db, 1);
  db.exec(`
    ALTER TABLE conversations ADD COLUMN scheduled_chat_job_id INTEGER;
    CREATE TABLE messaging_notification_deliveries (
      user_id INTEGER, channel TEXT, notification_id TEXT, state TEXT, attempts INTEGER
    );
  `);
  const at = "2026-03-08 12:00:00";
  const ids = [];
  for (let i = 0; i < MAX_PENDING_CHAT_NOTIFICATIONS * 2; i++) {
    ids.push("msg_" + addAnswer(db, i % 2 ? 10 : 11, "Answer " + i, at));
  }
  for (let i = 0; i < MAX_PENDING_CHAT_NOTIFICATIONS * 5; i++) {
    addAnswer(db, 11, "Pending hand-off", at, "complete", '{"primaryAcknowledgment":true}');
  }
  addAnswer(db, 13, "Different account", at);
  const inline = JSON.stringify({ inlineSelection: { requestId: "popup" } });
  addAnswer(db, 11, "Original", at, "complete", inline);
  const last = addAnswer(db, 11, "Reconciled", at, "complete", inline);
  const desktop = () => listPendingChatNotifications(db, 1).map(row => row.id);
  assert.deepEqual(desktop(), [...ids.slice(1 - MAX_PENDING_CHAT_NOTIFICATIONS), "msg_" + last]);
  const phone = { channel: "telegram", enabledAt: 0, chatCompletionsSince: 0 };
  assert.deepEqual(listPendingChatNotifications(db, 1, phone).map(row => row.id),
    ids.slice(0, MAX_PENDING_CHAT_NOTIFICATIONS));
  dismissChatNotifications(db, 1, [last]);
  assert.deepEqual(desktop(), ids.slice(-MAX_PENDING_CHAT_NOTIFICATIONS));
});

test("desktop polling leaves old message bodies unopened when the newest replies fill the inbox", t => {
  const db = notificationDatabase();
  t.after(() => db.close());
  ensureChatNotificationBaseline(db, 1);
  for (let i = 0; i < 500; i++) {
    addAnswer(db, 10, "Answer " + i, "2026-03-08 12:00:00", "complete", JSON.stringify({ i }));
  }
  const touched = new Set();
  // All non-null metadata in this fixture is valid. Count actual lookups,
  // independent of the wording of EXPLAIN in the bundled SQLite version.
  db.function("json_valid", { deterministic: true }, value => {
    if (value === null) return 0;
    touched.add(value);
    return 1;
  });
  assert.equal(listPendingChatNotifications(db, 1).length, MAX_PENDING_CHAT_NOTIFICATIONS);
  assert.ok(touched.size > 0 && touched.size <= MAX_PENDING_CHAT_NOTIFICATIONS * 4,
    "looked up " + touched.size + " different message bodies");
});

test("a blocked notification reader leaves the server responsive and rebinds receipts on every poll", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-notification-worker-"));
  const file = path.join(dir, "brain.db");
  const checkout = process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
  process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = path.resolve(import.meta.dirname, "..");
  const source = notificationDatabase();
  await source.backup(file);
  source.close();
  const db = new Database(file);
  t.after(async () => {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
    try {
      // Switching away from a removed volume must close the original
      // connection and never create a new database on the missing drive.
      const missing = path.join(dir, "missing.db");
      await assert.rejects(pendingChatPoll({ name: missing, readonly: false }, 1), { status: 503 });
      assert.equal(fs.existsSync(missing), false);
    } finally {
      if (checkout === undefined) delete process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
      else process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = checkout;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  db.pragma("journal_mode = DELETE");
  for (const id of [1, 2]) {
    assert.deepEqual(await pendingChatPoll(db, id), []);
    assert.deepEqual(await unreadChatPoll(db, id), []);
  }
  const first = addAnswer(db, 10, "First", "2026-03-08 12:00:00");
  const other = addAnswer(db, 13, "Second", "2026-03-08 12:00:00");
  db.exec("BEGIN EXCLUSIVE");
  const blocked = pendingChatPoll(db, 1);
  const viewers = Array.from({ length: 50 }, () => pendingChatPoll(db, 1));
  const detached = new AbortController();
  const cancelled = assert.rejects(pendingChatPoll(db, 1, detached.signal), { name: "AbortError" });
  detached.abort();
  invalidateChatPoll(db, 1);
  const fresh = pendingChatPoll(db, 1);
  const next = unreadChatPoll(db, 2);
  let ticks = 0;
  const pulse = setInterval(() => ticks++, 10);
  const unlock = setTimeout(() => db.exec("ROLLBACK"), 180);
  try {
    const [notices, unread, saved, shared] = await Promise.all([blocked, next, fresh, Promise.all(viewers), cancelled]);
    for (const result of shared) assert.equal(result, notices, "one read across concurrent windows");
    assert.notEqual(saved, notices);
    assert.deepEqual(saved, notices);
    assert.ok(ticks > 1, "an exclusive SQLite lock must not block HTTP event-loop timers");
    assert.deepEqual(notices.map(row => row.id), ["msg_" + first]);
    assert.deepEqual(unread.map(row => row.id), ["msg_" + other]);
  } finally {
    clearInterval(pulse);
    clearTimeout(unlock);
  }
  assert.equal(dismissChatNotifications(db, 1, [first]), 1);
  assert.deepEqual(await pendingChatPoll(db, 1), []);
  assert.deepEqual(await unreadChatPoll(db, 1), []);
  assert.deepEqual(await pendingChatPoll(db, 2), listPendingChatNotifications(db, 2));
  const cancel = new AbortController();
  db.exec("BEGIN EXCLUSIVE");
  const running = unreadChatPoll(db, 2, cancel.signal);
  const abort = setTimeout(() => cancel.abort(), 50);
  try {
    await assert.rejects(running, { name: "AbortError" });
  } finally {
    db.exec("ROLLBACK");
    clearTimeout(abort);
  }
  assert.deepEqual(await unreadChatPoll(db, 2), listUnreadChatMessages(db, 2));
});

test("unchanged unread validators skip body reads but re-check local writes, rollbacks and timed answers", t => {
  const db = notificationDatabase();
  t.after(() => db.close());
  let threshold = "2026-03-08 12:03:59";
  db.function("datetime", (_now, _delay) => threshold);
  listUnreadChatMessages(db, 1);
  let parses = 0;
  db.function("json_valid", { deterministic: true }, value => {
    parses++;
    return value === null ? 0 : 1;
  });
  const first = addAnswer(db, 10, "Message", "2026-03-08 12:00:00", "complete", "{}");
  const stamp = readUnreadInbox(db, 1);
  assert.equal(stamp.rows.length, 1);
  assert.ok(parses > 0);
  parses = 0;
  assert.equal(readUnreadInbox(db, 1, stamp.etag).rows, null);
  assert.equal(parses, 0);
  assert.deepEqual(readUnreadInbox(db, 1).rows, stamp.rows);
  assert.ok(parses > 0);
  db.exec("BEGIN");
  db.prepare("DELETE FROM conversation_messages WHERE id=?").run(first);
  const none = readUnreadInbox(db, 1, stamp.etag);
  assert.deepEqual(none.rows, []);
  db.exec("ROLLBACK");
  assert.deepEqual(readUnreadInbox(db, 1, none.etag), stamp);
  assert.equal(dismissChatNotifications(db, 1, [first]), 1);
  assert.deepEqual(readUnreadInbox(db, 1, stamp.etag), none);

  const timed = addAnswer(db, 10, "Answer", "2026-03-08 12:04:00", "complete",
    JSON.stringify({ interactiveAnswer: { status: "generating" } }));
  assert.equal(readUnreadInbox(db, 1, none.etag).rows, null);
  assert.equal(readUnreadInbox(db, 1, none.etag).rows, null);
  threshold = "2026-03-08 12:04:00";
  const expired = readUnreadInbox(db, 1, none.etag);
  assert.deepEqual(expired.rows.map(row => row.id), ["msg_" + timed]);
  threshold = "2026-03-08 12:03:58";
  assert.deepEqual(readUnreadInbox(db, 1, expired.etag), none);
});

test("unread revalidation is account scoped and sees same-time edits and receipts in the worker", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-unread-revalidate-"));
  const file = path.join(dir, "brain.db");
  const previous = process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
  process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = path.resolve(import.meta.dirname, "..");
  const original = notificationDatabase();
  await original.backup(file);
  original.close();
  const db = new Database(file);
  t.after(async () => {
    db.close();
    try {
      await assert.rejects(pendingChatPoll({ name: path.join(dir, "missing.db"), readonly: false }, 1), { status: 503 });
    } finally {
      if (previous === undefined) delete process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
      else process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const empty = await unreadInboxPoll(db, 1, null);
  assert.deepEqual(empty.rows, []);
  assert.match(empty.etag, /^"unread-[\w-]{43}"$/);
  assert.equal((await unreadInboxPoll(db, 1, empty.etag)).rows, null);
  const other = await unreadInboxPoll(db, 2, empty.etag);
  assert.notEqual(other.etag, empty.etag);
  assert.deepEqual(other.rows, []);
  const id = addAnswer(db, 11, "Answer", "2026-03-08 12:00:00", "complete",
    JSON.stringify({ inlineSelection: { requestId: "first" } }));
  const first = await unreadInboxPoll(db, 1, empty.etag);
  assert.equal(first.rows[0].inlineSelectionId, "first");
  const [same, stale, unconditional] = await Promise.all([
    unreadInboxPoll(db, 1, first.etag), unreadInboxPoll(db, 1, empty.etag), unreadChatPoll(db, 1),
  ]);
  assert.equal(same.rows, null);
  assert.deepEqual(stale.rows, unconditional);
  assert.deepEqual(first.rows, unconditional);
  db.prepare("UPDATE conversation_messages SET metadata=? WHERE id=?")
    .run(JSON.stringify({ inlineSelection: { requestId: "other" } }), id);
  const edited = await unreadInboxPoll(db, 1, first.etag);
  assert.equal(edited.rows[0].inlineSelectionId, "other");
  assert.notEqual(edited.etag, first.etag);
  assert.equal(dismissChatNotifications(db, 1, [id]), 1);
  assert.deepEqual(await unreadInboxPoll(db, 1, edited.etag), empty);
  assert.deepEqual(await unreadInboxPoll(db, 1, "*"), empty);
});

test("unread dots share canonical and Garden identities, survive reloads, and reset for a new answer", () => {
  const db = notificationDatabase();
  try {
    addAnswer(db, 10, "Old history", "2026-08-30 08:00:00");
    assert.deepEqual(listUnreadChatMessages(db, 1), []);
    const garden = addAnswer(db, 11, "Garden answer", "2026-08-30 09:00:00");
    assert.deepEqual(listUnreadChatMessages(db, 1), [{ id: `msg_${garden}`, messageKeys: [`message:${garden}`], target: { ...gardenTarget, conversationId: "conv_garden" } }]);
    assert.equal(markUnreadChatMessagesSeen(db, 2, [garden]), 0);
    assert.equal(markUnreadChatMessagesSeen(db, 1, [], { surface: "dashboard_terminal", chatId: "conv_garden" }), 1);
    assert.deepEqual(listUnreadChatMessages(db, 1), []);
    const next = addAnswer(db, 11, "Next answer", "2026-08-30 10:00:00");
    assert.deepEqual(listUnreadChatMessages(db, 1).map(row => row.id), [`msg_${next}`]);
    assert.equal(markUnreadChatMessagesSeen(db, 1, [], gardenTarget), 1);
    assert.deepEqual(listUnreadChatMessages(db, 1), []);
  } finally { db.close(); }
});

test("unread dots cover every durable assistant surface beyond the corner-notice limit", () => {
  const db = notificationDatabase();
  try {
    listUnreadChatMessages(db, 1);
    ensureChatNotificationBaseline(db, 1);
    db.prepare("UPDATE conversations SET surface = 'quartz_ai' WHERE id = 11").run();
    const quartz = addAnswer(db, 11, "Page assistant", "2026-08-30 08:00:00");
    const voice = addAnswer(db, 15, "Voice", "2026-08-30 08:00:00");
    addAnswer(db, 12, "Temporary", "2026-08-30 09:00:00");
    addAnswer(db, 13, "Another account", "2026-08-30 09:00:00");
    for (let n = 0; n < MAX_PENDING_CHAT_NOTIFICATIONS + 5; n++) addAnswer(db, 10, `Answer ${n}`, "2026-08-30 10:00:00");
    assert.equal(listPendingChatNotifications(db, 1).length, MAX_PENDING_CHAT_NOTIFICATIONS);
    const unread = listUnreadChatMessages(db, 1);
    assert.equal(unread.length, MAX_PENDING_CHAT_NOTIFICATIONS + 7);
    assert.ok(unread.some(row => row.id === `msg_${quartz}`));
    assert.ok(unread.some(row => row.id === `msg_${voice}`));
    assert.equal(markUnreadChatMessagesSeen(db, 1, [quartz, voice]), 2);
    assert.equal(listUnreadChatMessages(db, 1).length, MAX_PENDING_CHAT_NOTIFICATIONS + 5);
  } finally { db.close(); }
});

test('visible message receipts resolve exact owned answers, never the rest of a selected chat', () => {
  const db = notificationDatabase();
  try {
    listUnreadChatMessages(db, 1);
    const visible = addAnswer(db, 11, 'Visible answer', '2026-08-30 10:00:00', 'complete',
      JSON.stringify({ documentAssistant: { entryId: 'editor-answer' } }));
    db.prepare('UPDATE conversation_messages SET client_message_id = ? WHERE id = ?').run('turn-visible', visible);
    const offscreen = addAnswer(db, 11, 'Offscreen answer', '2026-08-30 10:00:01');
    const pending = addAnswer(db, 11, 'Still generating', '2026-08-30 10:00:02', 'pending');
    const keys = ['client:turn-visible', 'entry:editor-answer', `message:${pending}`];
    const result = resolveViewedChatMessages(db, 1, gardenTarget, keys);
    assert.deepEqual(result, { ids: [visible], acknowledged: keys.slice(0, 2) });
    assert.deepEqual(resolveViewedChatMessages(db, 2, gardenTarget, keys).ids, []);
    assert.deepEqual(resolveViewedChatMessages(db, 1, otherGardenTarget, keys).ids, []);
    assert.deepEqual(resolveViewedChatMessages(db, 1, { surface: 'dashboard_terminal', chatId: 'conv_garden' }, keys).ids, [visible]);
    assert.ok(listPendingChatNotifications(db, 1).find(row => row.id === `msg_${visible}`).messageKeys.includes('client:turn-visible'));
    markUnreadChatMessagesSeen(db, 1, result.ids);
    assert.deepEqual(listPendingChatNotifications(db, 1).map(row => row.id), [`msg_${offscreen}`]);
    db.prepare("UPDATE conversation_messages SET status = 'complete' WHERE id = ?").run(pending);
    assert.deepEqual(resolveViewedChatMessages(db, 1, gardenTarget, [`message:${pending}`]).ids, [pending]);
  } finally { db.close(); }
});

test("the shared unread migration preserves answers already waiting in the account inbox", () => {
  const db = notificationDatabase();
  try {
    addAnswer(db, 10, "Already read", "2026-08-30 08:00:00");
    ensureChatNotificationBaseline(db, 1);
    const pending = addAnswer(db, 11, "Waiting to be read", "2026-08-30 09:00:00");
    addAnswer(db, 15, "Old spoken answer", "2026-08-30 09:00:00");
    assert.deepEqual(listUnreadChatMessages(db, 1).map(row => row.id), [`msg_${pending}`]);
    markUnreadChatMessagesSeen(db, 1, [], gardenTarget);
    assert.deepEqual(listUnreadChatMessages(db, 1), []);
  } finally { db.close(); }
});

test("reading a handoff cannot consume the delegated answer that finishes later", () => {
  const db = notificationDatabase();
  try {
    listUnreadChatMessages(db, 1);
    const id = addAnswer(db, 10, "Starting research", "2026-08-30 09:00:00", "complete", JSON.stringify({ externalAgentOutcome: "running" }));
    assert.deepEqual(listUnreadChatMessages(db, 1), []);
    assert.equal(markUnreadChatMessagesSeen(db, 1, [id]), 0);
    db.prepare("UPDATE conversation_messages SET content = 'Research answer', metadata = '{}', updated_at = '2026-08-30 10:00:00' WHERE id = ?").run(id);
    assert.deepEqual(listUnreadChatMessages(db, 1).map(row => row.id), [`msg_${id}`]);
  } finally { db.close(); }
});

test("overlapping first polls use the winning cursor for both notifications and unread dots", () => {
  const db = notificationDatabase();
  try {
    // Install a competing cursor after the initial SELECT but before the
    // INSERT OR IGNORE. A trigger makes the interleaving deterministic.
    db.exec(`
      CREATE TRIGGER first_gateway BEFORE INSERT ON chat_notification_baselines BEGIN
        INSERT INTO chat_notification_baselines (user_id, updated_at, message_id)
        VALUES (NEW.user_id, '2026-08-30 09:00:00', 0);
      END;
      CREATE TRIGGER first_window BEFORE INSERT ON chat_unread_baselines BEGIN
        INSERT INTO chat_unread_baselines (user_id, updated_at, message_id)
        VALUES (NEW.user_id, '2026-08-30 09:00:00', 0);
      END;
    `);
    addAnswer(db, 10, "Old", "2026-08-30 08:00:00");
    const reply = addAnswer(db, 10, "New", "2026-08-30 09:01:00");
    const voice = addAnswer(db, 15, "Voice", "2026-08-30 09:02:00");
    for (let poll = 0; poll < 2; poll++) {
      assert.deepEqual(listPendingChatNotifications(db, 1).map(row => row.id), [`msg_${reply}`]);
      assert.deepEqual(listUnreadChatMessages(db, 1).map(row => row.id), [`msg_${reply}`, `msg_${voice}`]);
    }
  } finally { db.close(); }
});

test("the first read draws a line under existing history", () => {
  const db = notificationDatabase();
  addAnswer(db, 10, "An old answer", "2026-08-30 09:00:00");

  assert.deepEqual(listPendingChatNotifications(db, 1), []);
  const baseline = ensureChatNotificationBaseline(db, 1);
  assert.equal(baseline.updated_at, "2026-08-30 09:00:00");

  const fresh = addAnswer(db, 10, "A new answer", "2026-08-30 09:05:00");
  const pending = listPendingChatNotifications(db, 1);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, `msg_${fresh}`);
  assert.equal(pending[0].title, "Response ready");
  assert.deepEqual(pending[0].target, {
    surface: "dashboard_terminal",
    chatId: "conv_terminal",
  });

  // A brand-new account with no history starts announcing immediately.
  assert.deepEqual(listPendingChatNotifications(db, 2), []);
  const first = addAnswer(db, 13, "First ever", "2026-08-30 09:06:00");
  assert.deepEqual(
    listPendingChatNotifications(db, 2).map((record) => record.id),
    [`msg_${first}`],
  );
});

test("Telegram replies never become Breadboard notifications", () => {
  const db = notificationDatabase();
  const oldTelegram = addAnswer(
    db,
    14,
    "An old Telegram reply",
    "2026-08-30 08:00:00",
    "complete",
    null,
    "telegram-chat-1:1",
  );

  assert.deepEqual(listPendingChatNotifications(db, 1), []);
  assert.deepEqual(ensureChatNotificationBaseline(db, 1), {
    updated_at: "",
    message_id: 0,
  });

  const terminal = addAnswer(
    db,
    10,
    "A Breadboard reply",
    "2026-08-30 08:05:00",
  );
  const freshTelegram = addAnswer(
    db,
    14,
    "A new Telegram reply",
    "2026-08-30 08:06:00",
    "complete",
    null,
    "telegram-chat-1:2",
  );

  assert.deepEqual(
    listPendingChatNotifications(db, 1).map((record) => record.id),
    [`msg_${terminal}`],
  );
  assert.equal(dismissChatNotifications(db, 1, [oldTelegram, freshTelegram]), 0);
  assert.match(
    source("../src/lib/telegram/inbound.ts"),
    /const clientMessageId = `telegram-\$\{/,
  );
});

test("a Garden response matches its canonical chat when opened in the Terminal hub", () => {
  const target = { ...gardenTarget, conversationId: 'conv_garden' };
  const hubTarget = { surface: 'dashboard_terminal', chatId: 'conv_garden' };
  assert.equal(sameChatNotificationTarget(target, hubTarget), true);
  assert.equal(sameChatNotificationTarget(hubTarget, target), true);
  assert.equal(sameChatNotificationTarget(target, gardenTarget), true);
  assert.equal(sameChatNotificationTarget(target, terminalTarget), false);
  assert.equal(sameChatNotificationTarget(target, otherGardenTarget), false);
  assert.equal(chatNotificationHref(target), '/gardens/breadboard-dev?chat=42');
  assert.equal(isChatNotificationTarget({ ...target, conversationId: 42 }), false);
});

test('Voice responses stay out of the shared inbox, including failures and later reads after closing', () => {
  const db = notificationDatabase();
  try {
    addAnswer(db, 15, 'Earlier spoken answer', '2026-09-06 08:00:00');
    assert.deepEqual(listPendingChatNotifications(db, 1), []);
    assert.deepEqual(ensureChatNotificationBaseline(db, 1), { updated_at: '', message_id: 0 });
    addAnswer(db, 15, 'Here is the news briefing.', '2026-09-06 08:05:00');
    addAnswer(db, 15, 'The answer could not finish.', '2026-09-06 08:06:00', 'failed');
    addAnswer(db, 15, 'Goodbye, Kuzey.', '2026-09-06 08:07:00');
    // Provenance survives renaming and requires no open voice window or
    // client-side dismissal. Ordinary chat notifications remain available.
    db.prepare('UPDATE conversations SET title = ? WHERE id = 15').run('Renamed conversation');
    db.prepare('UPDATE conversations SET title = ? WHERE id = 10').run('Voice');
    const terminal = addAnswer(db, 10, 'A typed chat answer.', '2026-09-06 08:08:00');
    const garden = addAnswer(db, 11, 'A garden answer.', '2026-09-06 08:09:00');
    for (let read = 0; read < 3; read++) {
      assert.deepEqual(listPendingChatNotifications(db, 1).map(record => record.id), [`msg_${terminal}`, `msg_${garden}`]);
    }
  } finally { db.close(); }
});

test("hidden workers and Telegram-owned continuations never raise false chat notices", () => {
  const db = notificationDatabase();
  listPendingChatNotifications(db, 1);

  addAnswer(
    db,
    14,
    "",
    "2026-08-30 08:10:00",
    "complete",
    JSON.stringify({
      delegatedAgentRun: true,
      externalAgentOutcome: "completed",
      externalAgentResult: "A complete research report",
      deliveryChannel: "telegram",
    }),
    "agent-launch-research-1",
  );
  addAnswer(
    db,
    14,
    "The final synthesis",
    "2026-08-30 08:11:00",
    "complete",
    JSON.stringify({
      internalAgentContinuation: true,
      deliveryChannel: "telegram",
    }),
    "browser-generated-continuation-id",
  );

  assert.deepEqual(listPendingChatNotifications(db, 1), []);

  const ordinary = addAnswer(
    db,
    10,
    "An ordinary in-app answer",
    "2026-08-30 08:12:00",
  );
  assert.deepEqual(
    listPendingChatNotifications(db, 1).map((record) => record.id),
    [`msg_${ordinary}`],
  );
});

test("delegated progress stays in Thinking until the synthesis is ready on either chat surface", (t) => {
  const db = notificationDatabase();
  t.after(() => db.close());
  listPendingChatNotifications(db, 1);
  const progress = "Max Research is reviewing the evidence while Deep Research builds your personalized beginner program. I’ll combine their results into one calorie, diet, training, supplement, and August 2027 roadmap.";
  const externalAgents = [{ agentName: "Max Research", carried: false }, { agentName: "Deep Research" }];
  const verification = { externalAgents };
  assert.equal(assistantHandoffContent({ content: progress, verification }), progress);

  for (const conversationId of [10, 11]) {
    // Both canonical and reconciled Garden metadata must follow the same rule.
    for (const metadata of [{ verification }, { toolCalls: { verification } }]) {
      const id = addAnswer(db, conversationId, progress, "2026-09-07 10:30:00", "complete", JSON.stringify(metadata));
      assert.deepEqual(listPendingChatNotifications(db, 1), []);
      assert.equal(dismissChatNotifications(db, 1, [id]), 0);
    }
  }
  const synthesis = "Here are the combined calorie, diet, training, supplement, and timeline recommendations.";
  const returned = { externalAgents: externalAgents.map(agent => ({ ...agent, carried: true })) };
  assert.equal(assistantHandoffContent({ content: synthesis, verification: returned }), "");
  const finalIds = [10, 11].map(conversationId => addAnswer(db, conversationId, synthesis,
    "2026-09-07 10:40:00", "complete", JSON.stringify({ internalAgentContinuation: true, verification: returned })));
  for (let poll = 0; poll < 2; poll++) {
    assert.deepEqual(listPendingChatNotifications(db, 1).map(record => record.id), finalIds.map(id => `msg_${id}`));
  }
  assert.equal(dismissChatNotifications(db, 1, finalIds), 2);
  assert.deepEqual(listPendingChatNotifications(db, 1), []);
});

test("viewing or baselining a running worker cannot consume its eventual result", (t) => {
  const db = notificationDatabase();
  t.after(() => db.close());
  const id = addAnswer(db, 10, "Research is running.", "2026-09-07 10:30:00", "complete",
    JSON.stringify({ externalAgent: true, externalAgentOutcome: "running" }));
  assert.deepEqual(listPendingChatNotifications(db, 1), []);
  assert.deepEqual(ensureChatNotificationBaseline(db, 1), { updated_at: "", message_id: 0 });
  assert.equal(dismissChatNotificationsForTarget(db, 1, { surface: "dashboard_terminal", chatId: "conv_terminal" }), 0);
  assert.equal(dismissChatNotifications(db, 1, [id]), 0);
  // A fast worker can finish within the same SQLite timestamp second.
  db.prepare("UPDATE conversation_messages SET content = ?, metadata = ? WHERE id = ?")
    .run("The research report is ready.", JSON.stringify({ externalAgent: true, externalAgentOutcome: "completed" }), id);
  assert.deepEqual(listPendingChatNotifications(db, 1).map(record => record.id), [`msg_${id}`]);
});

test("preambles and empty progress do not notify or crowd finished answers out of the inbox", (t) => {
  const db = notificationDatabase();
  t.after(() => db.close());
  listPendingChatNotifications(db, 1);
  const answer = addAnswer(db, 10, "An actual answer.", "2026-09-07 10:30:00");
  const progress = "I am preparing the answer.";
  for (let index = 0; index < MAX_PENDING_CHAT_NOTIFICATIONS * 4 + 1; index++) {
    addAnswer(db, 10, `\n\t${progress}\n`, "2026-09-07 10:31:00", "complete",
      JSON.stringify({ delegatedAgentPreamble: progress }));
  }
  addAnswer(db, 10, "\n\t ", "2026-09-07 10:32:00", "complete", JSON.stringify({ progressNotes: [progress] }));
  assert.deepEqual(listPendingChatNotifications(db, 1).map(record => record.id), [`msg_${answer}`]);
});

test("real answers, carried results, and failures still notify with delegation metadata", (t) => {
  const db = notificationDatabase();
  t.after(() => db.close());
  listPendingChatNotifications(db, 1);
  const cases = [
    { content: "Ordinary answer." },
    { content: "Answer with no workers.", metadata: { verification: { externalAgents: [] } } },
    { content: "Results plus follow-up work.", metadata: { verification: { externalAgents: [{ carried: true }, { carried: false }] } } },
    { content: "Reconciled results.", metadata: { toolCalls: { verification: { externalAgents: [{ carried: true }] } } } },
    { content: "The finished answer.", metadata: { delegatedAgentPreamble: "I am preparing the answer." } },
    { content: "Research failed.", status: "failed", metadata: { verification: { externalAgents: [{ carried: false }] } } },
    { content: "Worker failed.", metadata: { externalAgentOutcome: "failed", delegatedAgentPreamble: "Worker failed." } },
    { content: "", status: "failed" },
  ];
  const ids = cases.map(({ content, status = "complete", metadata = null }) =>
    addAnswer(db, 10, content, "2026-09-07 10:30:00", status, JSON.stringify(metadata)));
  const records = listPendingChatNotifications(db, 1);
  assert.deepEqual(records.map(record => record.id), ids.map(id => `msg_${id}`));
  assert.deepEqual(records.map(record => record.title), cases.map(({ status, metadata }) =>
    status === "failed" || metadata?.externalAgentOutcome === "failed" ? "Response failed" : "Response ready"));
});

test("a dismissal is permanent and belongs to the account", () => {
  const db = notificationDatabase();
  listPendingChatNotifications(db, 1);
  const terminal = addAnswer(db, 10, "Terminal answer", "2026-08-30 10:00:00");
  const garden = addAnswer(db, 11, "Garden answer", "2026-08-30 10:00:01");
  const failed = addAnswer(db, 11, "", "2026-08-30 10:00:02", "failed");
  addAnswer(db, 12, "Temporary chat answer", "2026-08-30 10:00:03");

  const before = listPendingChatNotifications(db, 1);
  assert.deepEqual(
    before.map((record) => record.id),
    [`msg_${terminal}`, `msg_${garden}`, `msg_${failed}`],
  );
  assert.equal(before[2].title, "Response failed");
  assert.equal(before[2].response, "The response could not be completed.");
  assert.deepEqual(before[1].target, { ...gardenTarget, conversationId: 'conv_garden' });

  assert.equal(dismissChatNotifications(db, 1, [terminal]), 1);
  assert.deepEqual(
    listPendingChatNotifications(db, 1).map((record) => record.id),
    [`msg_${garden}`, `msg_${failed}`],
  );
  // Dismissing again, or dismissing someone else's notice, changes nothing.
  assert.equal(dismissChatNotifications(db, 1, [terminal]), 0);
  assert.equal(dismissChatNotifications(db, 2, [garden]), 0);
  assert.deepEqual(
    listPendingChatNotifications(db, 1).map((record) => record.id),
    [`msg_${garden}`, `msg_${failed}`],
  );
});

test("reconciled copies of one Garden selection answer dismiss as one notice", () => {
  const db = notificationDatabase();
  listPendingChatNotifications(db, 1);
  const requestId = "selection-request-1";
  const first = addAnswer(
    db,
    11,
    "One explanation",
    "2026-08-30 10:30:00",
    "complete",
    JSON.stringify({ inlineSelection: { requestId } }),
  );
  const migratedCopy = addAnswer(
    db,
    11,
    "One explanation",
    "2026-08-30 10:30:01",
    "complete",
    JSON.stringify({ toolCalls: { inlineSelection: { requestId } }, migrated: true }),
  );

  // Canonical reconciliation produced two rows, but the inbox exposes the
  // newest representation of the logical answer only once.
  assert.deepEqual(
    listPendingChatNotifications(db, 1).map((record) => record.id),
    [`msg_${migratedCopy}`],
  );

  // Closing that one visible notice retires both row ids. Neither copy can
  // become the next poll's replacement notification.
  assert.equal(listPendingChatNotifications(db, 1)[0].inlineSelectionId, requestId);
  assert.equal(dismissChatNotifications(db, 1, [migratedCopy]), 2);
  assert.deepEqual(listPendingChatNotifications(db, 1), []);
  assert.deepEqual(
    db.prepare(`
      SELECT message_id
      FROM chat_notification_dismissals
      WHERE user_id = 1
      ORDER BY message_id
    `).all().map((row) => row.message_id),
    [first, migratedCopy],
  );
});

test("a dismissal written before deduplication also hides its reconciled copy", () => {
  const db = notificationDatabase();
  listPendingChatNotifications(db, 1);
  listUnreadChatMessages(db, 1);
  const requestId = "selection-request-before-fix";
  const first = addAnswer(
    db,
    11,
    "One older explanation",
    "2026-08-30 10:40:00",
    "complete",
    JSON.stringify({ inlineSelection: { requestId } }),
  );
  addAnswer(
    db,
    11,
    "One older explanation",
    "2026-08-30 10:40:01",
    "complete",
    JSON.stringify({ toolCalls: { inlineSelection: { requestId } }, migrated: true }),
  );

  assert.equal(listUnreadChatMessages(db, 1).length, 2);
  // This is the state produced by the previous implementation: only the row
  // whose close button was clicked was recorded as dismissed.
  db.prepare(`
    INSERT INTO chat_notification_dismissals (user_id, message_id)
    VALUES (1, ?)
  `).run(first);

  assert.deepEqual(listPendingChatNotifications(db, 1), []);
  assert.deepEqual(listUnreadChatMessages(db, 1), []);
  db.close();
});

test("looking at a chat retires every finished answer in it", () => {
  const db = notificationDatabase();
  listPendingChatNotifications(db, 1);
  const terminal = addAnswer(db, 10, "Terminal answer", "2026-08-30 11:00:00");
  const garden = addAnswer(db, 11, "Garden answer", "2026-08-30 11:00:01");
  addAnswer(db, 11, "Still streaming", "2026-08-30 11:00:02", "pending");

  // The same legacy chat id under another garden is a different chat.
  assert.equal(dismissChatNotificationsForTarget(db, 1, otherGardenTarget), 0);
  assert.equal(dismissChatNotificationsForTarget(db, 1, gardenTarget), 1);
  assert.deepEqual(
    listPendingChatNotifications(db, 1).map((record) => record.id),
    [`msg_${terminal}`],
  );

  // The answer that was still streaming is announced once it finishes.
  db.prepare(
    "UPDATE conversation_messages SET status = 'complete', updated_at = ? WHERE content = 'Still streaming'",
  ).run("2026-08-30 11:00:05");
  assert.equal(listPendingChatNotifications(db, 1).length, 2);

  assert.equal(
    dismissChatNotificationsForTarget(db, 1, {
      surface: "dashboard_terminal",
      chatId: "conv_terminal",
    }),
    1,
  );
  assert.equal(dismissChatNotifications(db, 1, [garden]), 0);
  assert.equal(listPendingChatNotifications(db, 1).length, 1);
});

test("every surface reports the chat it shows and opens notices in place", () => {
  const toast = source("../src/app/components/toast.tsx");
  const dashboard = source("../src/app/dashboard/dashboard-client.tsx");
  const terminal = source(
    "../src/app/components/hermes/dashboard-agent-terminal.tsx",
  );
  const gardenWorkspace = source(
    "../src/app/gardens/[clusterSlug]/workspace-client.tsx",
  );
  const route = source("../src/app/api/chat-notifications/route.ts");
  const replyRoute = source("../src/app/api/chat-notifications/reply/route.ts");
  const schema = source("../src/lib/conversations/schema.ts");

  // The list on screen is the server's list; nothing is kept per browser.
  assert.match(toast, /['"]\/api\/chat-notifications(?:\?center=1)?['"]/);
  assert.doesNotMatch(toast, /localStorage/);
  assert.match(toast, /postChatNotificationDismissal\(\{ dismiss: \[notificationId\] \}\)/);
  assert.match(toast, /postChatNotificationDismissal\(\{ seen: target \}\)/);
  assert.match(toast, /CHAT_RESPONSE_SEEN_EVENT/);

  assert.match(route, /export async function POST/);
  assert.match(route, /dismissChatNotificationsForTarget/);
  assert.match(replyRoute, /resolveNotificationReply/);
  assert.match(replyRoute, /startSessionEventPump\(runtime\)/);
  assert.match(replyRoute, /startConversationTurn\(\{/);
  assert.match(replyRoute, /getHermesUserSettings\(userId\)/);
  assert.match(schema, /ensureChatNotificationSchema\(database\)/);

  // Viewing a chat is reported by both surfaces; the Terminal only while the
  // dock is actually showing it.
  assert.match(terminal, /const viewingChatId = bodyMounted \? session\.sessionId : null/);
  assert.match(terminal, /useChatNotificationView\(viewingChatId/);
  assert.match(gardenWorkspace, /useChatNotificationView\(viewingChatId/);

  // A Terminal notice on the dashboard opens the dock without a navigation.
  assert.match(dashboard, /onOpenChat=\{openChatFromNotification\}/);
  assert.match(dashboard, /requestChatNotificationOpen\(target\)/);
  assert.match(terminal, /CHAT_NOTIFICATION_OPEN_REQUEST_EVENT/);
  assert.match(terminal, /openNotificationChatRef\.current\(chatId\)/);
});

test("both destination pages accept notification deep links", () => {
  const gardenPage = source("../src/app/gardens/[clusterSlug]/page.tsx");
  const gardenWorkspace = source(
    "../src/app/gardens/[clusterSlug]/workspace-client.tsx",
  );
  const terminalPage = source("../src/app/terminal/page.tsx");
  const terminal = source(
    "../src/app/components/hermes/dashboard-agent-terminal.tsx",
  );

  assert.match(gardenPage, /requested\.chat/);
  assert.match(gardenPage, /initialChatId=\{initialChatId\}/);
  assert.match(gardenWorkspace, /openChatById\(requested\)/);
  assert.match(terminalPage, /requested\.terminalChat/);
  assert.match(
    terminalPage,
    /initialTerminalChatId=\{initialTerminalChatId\}/,
  );
  assert.match(terminal, /openHistorySession\(requested\)/);
  assert.match(terminal, /takeChatNotificationReply\(window\.sessionStorage/);
});

test("an upload failure already shown in the dialog is not repeated in the corner", () => {
  const gardenWorkspace = source(
    "../src/app/gardens/[clusterSlug]/workspace-client.tsx",
  );
  const uploadStore = source("../src/lib/garden-upload-store.ts");
  assert.match(gardenWorkspace, /showUploadRef\.current = showUpload/);
  assert.match(
    gardenWorkspace,
    /event\.type === "error" && event\.canceled !== true && typeof event\.error === "string" && !showUploadRef\.current\) \{\s*addToast\(`\$\{record\.filename\}: \$\{event\.error\}`\)/,
  );
  assert.match(
    gardenWorkspace,
    /isTaskStatusVisible: \(taskId\) =>\s*showUploadRef\.current && selectedUploadTaskIdRef\.current === taskId/,
  );
  const gatedTaskErrors = uploadStore.match(
    /if \(!taskStatusVisible\(clusterSlug, taskId\)\) \{\s*sinkToast\(clusterSlug, \{ message: `\$\{file\.name\}: \$\{(?:message|streamError)\}` \}\);/g,
  );
  assert.equal(gatedTaskErrors?.length, 4);
  // Stream failures and restored-job errors now share failFile's visibility gate.
  const failFile = uploadStore.match(/const failFile = \([\s\S]*?\n  \};/)?.[0] ?? "";
  assert.match(failFile, /if \(!taskStatusVisible\(clusterSlug, taskId\)\) \{\s*sinkToast\(clusterSlug,/);
  assert.match(uploadStore, /failFile\(key, file\.name, streamError, streamRecoveryId\)/);
  assert.match(uploadStore, /failFile\(key, file\.name, message, recoveryIdFromEvent\(event\)\)/);
});

test("a retried failure is not news, and a retry after a delivered answer is a follow-up, not a replacement", () => {
  const db = notificationDatabase();
  try {
    addAnswer(db, 10, "Old history", "2026-11-26 08:00:00");
    ensureChatNotificationBaseline(db, 1);
    const ask = (clientMessageId, internal, at) => db.prepare(`INSERT INTO conversation_messages
      (conversation_id, client_message_id, role, content, status, updated_at, metadata) VALUES (10, ?, 'user', 'Prepare a daily AI paper briefing', 'complete', ?, ?)`)
      .run(clientMessageId, at, internal ? '{"internalAgentContinuation":true}' : null);
    // arXiv briefing, 2026-11-26: scheduled run failed, first retry failed, second retry answered.
    ask("schedule-6", false, "2026-11-26 08:13:16");
    const scheduled = addAnswer(db, 10, "", "2026-11-26 08:13:43", "failed", null, "schedule-6");
    ask("recovery:r1", true, "2026-11-26 08:13:46");
    const firstRetry = addAnswer(db, 10, "", "2026-11-26 08:13:50", "failed", null, "recovery:r1");
    ask("recovery:r2", true, "2026-11-26 08:13:52");
    const briefing = addAnswer(db, 10, "# Daily AI paper briefing", "2026-11-26 08:22:38", "complete", null, "recovery:r2");
    let pending = listPendingChatNotifications(db, 1);
    assert.deepEqual(pending.map(item => item.id), [`msg_${briefing}`]);
    assert.equal(pending[0].title, "Response ready");
    assert.ok(!pending.some(item => [scheduled, firstRetry].includes(Number(item.id.slice(4)))));

    // A further retry after the delivered briefing is labelled as a follow-up.
    ask("recovery:r3", true, "2026-11-26 08:22:43");
    const followUp = addAnswer(db, 10, "The slide is now saved.", "2026-11-26 08:24:09", "complete", null, "recovery:r3");
    pending = listPendingChatNotifications(db, 1);
    assert.equal(pending.find(item => item.id === `msg_${followUp}`).title, "Follow-up ready");
    assert.equal(pending.find(item => item.id === `msg_${briefing}`).title, "Response ready");

    // A retry that fails itself still raises its failure.
    ask("next", false, "2026-11-26 09:00:00");
    addAnswer(db, 10, "", "2026-11-26 09:00:05", "failed", null, "next");
    ask("recovery:r4", true, "2026-11-26 09:00:06");
    const failedRetry = addAnswer(db, 10, "", "2026-11-26 09:00:09", "failed", null, "recovery:r4");
    assert.equal(listPendingChatNotifications(db, 1).find(item => item.id === `msg_${failedRetry}`).title, "Response failed");
    db.prepare("UPDATE conversation_messages SET metadata = ? WHERE role='user' AND client_message_id='next'").run("{");
    assert.equal(listPendingChatNotifications(db, 1).find(item => item.id === `msg_${failedRetry}`).title, "Response failed");
  } finally {
    db.close();
  }
});
