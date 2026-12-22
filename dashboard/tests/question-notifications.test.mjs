import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { isChatNotificationRecord, isNotificationClarification } from '../src/lib/chat-notification-inbox.ts';
import { notificationHistoryItem } from '../src/lib/notification-history.ts';
import { listNotificationHistory, saveNotificationHistory, markNotificationHistoryRead } from '../src/lib/chat-notifications/history.ts';
import { dismissQuestionNotifications, listPendingQuestionNotifications, questionNotificationId,
  isQuestionResolved, recordQuestionNotification, resolveQuestionNotification } from '../src/lib/chat-notifications/questions.ts';
import { ensureChatNotificationSchema, listPendingChatNotifications } from '../src/lib/chat-notifications/store.ts';
import { readChatRuntimeControl } from '../src/lib/hermes/chat-runtime-control.ts';

function database(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY);
    INSERT INTO users VALUES(1),(2);
    CREATE TABLE clusters(id INTEGER PRIMARY KEY, slug TEXT);
    INSERT INTO clusters VALUES(1,'signals');
    CREATE TABLE conversations(id INTEGER PRIMARY KEY, public_id TEXT, user_id INTEGER, title TEXT, surface TEXT,
      default_garden_id INTEGER, legacy_chat_session_id INTEGER, temporary INTEGER DEFAULT 0, buzz_room_id INTEGER, origin_label TEXT);
    INSERT INTO conversations(id,public_id,user_id,title,surface,default_garden_id,legacy_chat_session_id) VALUES
      (1,'conv_main',1,'Research','dashboard_terminal',NULL,NULL),
      (2,'conv_other',2,'Other account','dashboard_terminal',NULL,NULL),
      (3,'conv_garden',1,'Garden chat','garden_chat',1,42);
    CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, client_message_id TEXT,
      role TEXT DEFAULT 'assistant', content TEXT, status TEXT DEFAULT 'complete', metadata TEXT, updated_at TEXT);
    CREATE TABLE hermes_runtime_sessions(id INTEGER PRIMARY KEY, user_id INTEGER, conversation_id INTEGER, runtime_metadata TEXT);
    INSERT INTO hermes_runtime_sessions(id,user_id,conversation_id) VALUES(1,1,1),(2,2,2),(3,1,3);
    CREATE TABLE hermes_runs(id TEXT PRIMARY KEY, runtime_session_id INTEGER, status TEXT, dispatch_json TEXT, started_at TEXT, heartbeat_at TEXT);
  `);
  for (const id of [1,2,3]) db.prepare('INSERT INTO hermes_runs VALUES(?,?,?, ?,?,?)')
    .run(`run${id}`,id,'active','{}',new Date().toISOString(),new Date().toISOString());
  ensureChatNotificationSchema(db);
  listPendingChatNotifications(db,1);
  return db;
}

function ask(db, session = 1, requestId = 'request1') {
  recordQuestionNotification(db, { runtimeSessionId: session, runId: `run${session}`, requestId,
    question: 'Which period should I research?', choices: ['This year', 'Last year'] });
}

test('Ask Here and nested highlights never take over the main Garden activity or clarification', t => {
  const db = database(t);
  db.exec(`ALTER TABLE hermes_runtime_sessions ADD COLUMN chat_session_id INTEGER;
    UPDATE hermes_runtime_sessions SET chat_session_id=42 WHERE id=3;
    INSERT INTO hermes_runtime_sessions VALUES
      (4,1,3,'{"inlineTurnId":"selection"}',42),
      (5,1,3,'{"inlineTurnId":"nested"}',42);`);
  ask(db,3,'main');
  for (const id of [4,5]) {
    const time = new Date(Date.now() + id * 1000).toISOString();
    db.prepare("INSERT INTO hermes_runs VALUES(?,?,'active','{}',?,?)").run(`run${id}`,id,time,time);
    ask(db,id,`highlight-${id}`);
    const control = readChatRuntimeControl(db,42);
    assert.equal(control.runId,'run3');
    assert.equal(control.pendingClarification.requestId,'main');
  }
  db.exec("UPDATE hermes_runs SET status='completed' WHERE id='run3'");
  assert.equal(readChatRuntimeControl(db,42),null, 'only highlights are still running');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hermes_runs WHERE status='active' AND runtime_session_id IN (4,5)").get().n,2);
});

test('reopening a chat restores its run and question after the notification is dismissed', t => {
  const db = database(t);
  db.exec('ALTER TABLE hermes_runtime_sessions ADD COLUMN chat_session_id INTEGER; UPDATE hermes_runtime_sessions SET chat_session_id=42 WHERE id=3');
  ask(db,3);
  dismissQuestionNotifications(db,1,[],{ surface:'garden_chat',chatId:'42',gardenSlug:'signals' });
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
  assert.deepEqual(readChatRuntimeControl(db,42), { sessionId:3, runId:'run3', pendingClarification:{
    requestId:'request1', question:'Which period should I research?', choices:['This year','Last year'],
  }});
  assert.equal(readChatRuntimeControl(db,99),null);
  resolveQuestionNotification(db,3,'request1');
  ask(db,3); // an old event replay must not put the answered question back
  assert.equal(readChatRuntimeControl(db,42).pendingClarification,null);
  ask(db,3,'second');
  resolveQuestionNotification(db,3,'request1'); // late first reply cannot clear the next question
  assert.equal(readChatRuntimeControl(db,42).pendingClarification.requestId,'second');
  resolveQuestionNotification(db,3,'second');
  assert.equal(readChatRuntimeControl(db,42).pendingClarification,null);
  db.exec("UPDATE hermes_runs SET status='completed' WHERE id='run3'");
  assert.equal(readChatRuntimeControl(db,42),null);
});

test('existing pending receipts and temporary chats also restore answer controls', t => {
  const db = database(t);
  db.exec('ALTER TABLE hermes_runtime_sessions ADD COLUMN chat_session_id INTEGER; UPDATE hermes_runtime_sessions SET chat_session_id=42 WHERE id=3');
  ask(db,3);
  db.exec("UPDATE hermes_runs SET dispatch_json='{}' WHERE id='run3'; UPDATE chat_question_notifications SET dismissed=1");
  assert.match(readChatRuntimeControl(db,42).pendingClarification.question,/Which period/);
  resolveQuestionNotification(db,3,'request1');
  assert.equal(readChatRuntimeControl(db,42).pendingClarification,null);
  db.exec('UPDATE conversations SET temporary=1 WHERE id=3');
  ask(db,3,'private-question');
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
  assert.equal(readChatRuntimeControl(db,42).pendingClarification.requestId,'private-question');
  db.exec("UPDATE hermes_runs SET heartbeat_at='2000-01-01T00:00:00Z' WHERE id='run3'");
  assert.equal(readChatRuntimeControl(db,42),null);
});

test('a reopened chat uses the original question deadline even before the expiry event arrives', t => {
  const db = database(t);
  db.exec('ALTER TABLE hermes_runtime_sessions ADD COLUMN chat_session_id INTEGER; UPDATE hermes_runtime_sessions SET chat_session_id=42 WHERE id=3');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const expiresAtMs = Date.now() + 10_000;
  recordQuestionNotification(db, { runtimeSessionId: 3, runId: 'run3', requestId: 'timed',
    question: 'Which chapter?', choices: [], expiresAtMs });
  t.mock.timers.tick(9_000);
  assert.equal(readChatRuntimeControl(db,42).pendingClarification.expiresAtMs, expiresAtMs);
  t.mock.timers.tick(1_000);
  assert.equal(readChatRuntimeControl(db,42).pendingClarification, null);
  assert.deepEqual(listPendingQuestionNotifications(db,1), []);
});

test('pending questions notify before a response completes, with the exact chat and choices', t => {
  const db = database(t);
  ask(db); ask(db,2); ask(db,3);
  const notices = listPendingQuestionNotifications(db,1);
  assert.equal(notices.length,2);
  assert.equal(notices[0].title,'Answer needed');
  assert.equal(notices[0].kind,'chat_question');
  assert.match(notices[0].response,/Which period.*\n\n• This year\n\n• Last year/);
  assert.deepEqual(notices[0].target,{ surface:'dashboard_terminal',chatId:'conv_main' });
  assert.deepEqual(notices[1].target,{ surface:'garden_chat',chatId:'42',gardenSlug:'signals',conversationId:'conv_garden' });
  assert.ok(notices.every(isChatNotificationRecord));
  assert.deepEqual(notices[0].clarification, { sessionId: 1, requestId: 'request1',
    question: 'Which period should I research?', choices: ['This year', 'Last year'] });
  assert.equal(notices[1].clarification.sessionId, 3);
  assert.equal(listPendingQuestionNotifications(db,2).length,1);
  assert.deepEqual(listPendingChatNotifications(db,1),[]);
});

test('notification history keeps answer controls after reading, but removes them when the question ends', t => {
  const db = database(t);
  ask(db);
  const [notice] = listPendingQuestionNotifications(db, 1);
  saveNotificationHistory(db, 1, [notificationHistoryItem(notice)]);
  dismissQuestionNotifications(db, 1, [questionNotificationId(notice.id)]);
  markNotificationHistoryRead(db, 1, [`chat-notification:${notice.id}`]);
  assert.deepEqual(listPendingQuestionNotifications(db, 1), []);
  assert.deepEqual(listNotificationHistory(db, 1)[0].clarification, notice.clarification);
  assert.equal(listNotificationHistory(db, 1)[0].read, true);
  assert.deepEqual(listNotificationHistory(db, 2), []);
  ask(db, 1, 'replacement');
  assert.equal(listNotificationHistory(db, 1)[0].clarification, undefined);
  assert.deepEqual(listPendingQuestionNotifications(db, 1).map(row => row.clarification.requestId), ['replacement']);
  const [replacement] = listPendingQuestionNotifications(db, 1);
  saveNotificationHistory(db, 1, [notificationHistoryItem(replacement)]);
  resolveQuestionNotification(db, 1, 'replacement');
  assert.ok(listNotificationHistory(db, 1).every(row => row.clarification === undefined));
});

test('question payloads preserve free-text prompts and validate structured answer controls', t => {
  const db = database(t);
  recordQuestionNotification(db, { runtimeSessionId: 1, runId: 'run1', requestId: 'free-text',
    question: 'What should I focus on?', choices: [] });
  const [notice] = listPendingQuestionNotifications(db, 1);
  assert.deepEqual(notice.clarification.choices, []);
  assert.equal(notice.clarification.question, notice.response);
  for (const change of [{ sessionId: 0 }, { requestId: '' }, { question: 42 }, { choices: [false] }]) {
    const clarification = { ...notice.clarification, ...change };
    assert.equal(isNotificationClarification(clarification), false);
    assert.equal(isChatNotificationRecord({ ...notice, clarification }), false);
  }
  db.exec("UPDATE hermes_runs SET dispatch_json='{}' WHERE id='run1'");
  assert.equal(listPendingQuestionNotifications(db, 1)[0].clarification.requestId, 'free-text', 'legacy receipt still supports typed answers');
});

test('dismissals survive event replay, stay account scoped, and leave the final answer unread', t => {
  const db = database(t);
  ask(db);
  const [notice] = listPendingQuestionNotifications(db,1);
  const id = questionNotificationId(notice.id);
  assert.equal(dismissQuestionNotifications(db,2,[id]),0);
  assert.equal(dismissQuestionNotifications(db,1,[id]),1);
  ask(db);
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
  ask(db,1,'request2');
  assert.equal(listPendingQuestionNotifications(db,1).length,1);
  db.exec("UPDATE hermes_runs SET status='completed' WHERE id='run1'");
  db.prepare('INSERT INTO conversation_messages(id,conversation_id,content,updated_at) VALUES(1,1,?,?)')
    .run('Research is ready.',new Date().toISOString());
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
  assert.equal(listPendingChatNotifications(db,1)[0].title,'Response ready');
});

test('answering, expiry, cancellation, and an abandoned runtime clear pending questions', t => {
  const db = database(t);
  ask(db);
  resolveQuestionNotification(db,2,'request1');
  assert.equal(listPendingQuestionNotifications(db,1).length,1);
  resolveQuestionNotification(db,1,'request1');
  ask(db);
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
  ask(db,1,'expires');
  resolveQuestionNotification(db,1,'expires');
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
  for (const status of ['completed','error','cancelled']) {
    ask(db,1,status);
    db.prepare('UPDATE hermes_runs SET status=? WHERE id=?').run(status,'run1');
    assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
  }
  db.exec("UPDATE hermes_runs SET status='active', started_at='2000-01-01T00:00:00Z', heartbeat_at=NULL WHERE id='run1'");
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
});

test('viewing a chat dismisses its questions across windows without silencing other chats', t => {
  const db = database(t);
  ask(db); ask(db,3);
  assert.equal(dismissQuestionNotifications(db,1,[],{ surface:'garden_chat',chatId:'42',gardenSlug:'wrong' }),0);
  assert.equal(dismissQuestionNotifications(db,1,[],{ surface:'dashboard_terminal',chatId:'conv_garden' }),1);
  assert.equal(listPendingQuestionNotifications(db,1).length,1);
  assert.equal(dismissQuestionNotifications(db,1,[],{ surface:'dashboard_terminal',chatId:'conv_main' }),1);
  assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
});

test('temporary chats, Voice, Buzz, and messaging turns keep their existing notification exclusions', t => {
  const db = database(t);
  ask(db);
  for (const state of ["temporary=1", "origin_label='Voice'", "buzz_room_id=9", "surface='quartz_ai'"]) {
    db.exec(`UPDATE conversations SET ${state} WHERE id=1`);
    ask(db,1,`excluded-${state}`);
    assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_question_notifications').get().n,1);
    db.exec("UPDATE conversations SET temporary=0,origin_label=NULL,buzz_room_id=NULL,surface='dashboard_terminal' WHERE id=1");
  }
  for (const [clientId,metadata] of [['telegram-turn','{}'],['message','{"deliveryChannel":"whatsapp"}'],['delegate','{"delegatedAgentRun":true}']]) {
    db.prepare('UPDATE hermes_runs SET dispatch_json=? WHERE id=?').run(JSON.stringify({clientMessageId:clientId}),'run1');
    db.prepare('INSERT OR REPLACE INTO conversation_messages(id,conversation_id,client_message_id,metadata) VALUES(1,1,?,?)').run(clientId,metadata);
    ask(db,1,`excluded-${clientId}`);
    assert.deepEqual(listPendingQuestionNotifications(db,1),[]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_question_notifications').get().n,1);
  }
  for (const id of ['msg_1','question_0','question_-1','question_1junk']) assert.equal(questionNotificationId(id),null);
});

test('Bread asks once for desktop input and never repeats a phone question as an app alert', t => {
  const db=database(t);
  db.exec("UPDATE conversations SET origin_label='Primary',title='Previous question' WHERE id=1");
  for (const clientMessageId of ['telegram-phone','whatsapp-phone','desktop']) {
    db.prepare("UPDATE hermes_runs SET dispatch_json=? WHERE id='run1'").run(JSON.stringify({clientMessageId}));
    ask(db,1,clientMessageId);
  }
  assert.deepEqual(listPendingQuestionNotifications(db,1).map(n=>[n.chatTitle,n.clarification.requestId]),[['Bread','desktop']]);
  assert.equal(db.prepare("SELECT count(*) FROM chat_question_notifications").pluck().get(),1);
});

test('answer notices are headed by the prompt, or by the channel for messaging chats', t => {
  const db = database(t);
  const add = db.prepare('INSERT INTO conversation_messages(conversation_id,role,content,updated_at) VALUES(1,?,?,?)');
  add.run('user', '/research   How do\ntides work?', '2099-01-01 00:00:00');
  add.run('assistant', 'The moon.', '2099-01-01 00:00:01');
  assert.equal(listPendingChatNotifications(db,1).at(-1).chatTitle, 'How do tides work?');
  db.exec("UPDATE conversations SET origin_label='WhatsApp' WHERE id=1");
  assert.equal(listPendingChatNotifications(db,1).at(-1).chatTitle, 'WhatsApp');
});

test('a question answered from a notification reads as resolved, so a reopened chat does not ask again', t => {
  const db = database(t);
  ask(db);
  assert.equal(isQuestionResolved(db, 1, 'request1'), false);
  resolveQuestionNotification(db, 1, 'request1');
  assert.equal(isQuestionResolved(db, 1, 'request1'), true);
  // The runtime's replayed request neither revives the receipt nor the control snapshot.
  ask(db);
  assert.equal(isQuestionResolved(db, 1, 'request1'), true);
  assert.equal(JSON.parse(db.prepare("SELECT dispatch_json FROM hermes_runs WHERE id='run1'").get().dispatch_json)
    .pendingClarification, null);
  assert.equal(isQuestionResolved(db, 1, 'unknown'), false);
});
