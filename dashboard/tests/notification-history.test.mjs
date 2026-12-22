import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { ensureChatNotificationSchema, listPendingChatNotifications, dismissChatNotifications, listRecentChatNotifications } from '../src/lib/chat-notifications/store.ts';
import { initializeNotificationHistory, listNotificationHistory, saveNotificationHistory, markNotificationHistoryRead, clearNotificationHistory } from '../src/lib/chat-notifications/history.ts';
import { notificationHistoryItem, parseDeliveredNotification } from '../src/lib/notification-history.ts';

function database() {
  const db=new Database(':memory:');
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY);INSERT INTO users VALUES(1),(2);
    CREATE TABLE clusters(id INTEGER PRIMARY KEY,slug TEXT);INSERT INTO clusters VALUES(1,'signals');
    CREATE TABLE conversations(id INTEGER PRIMARY KEY,public_id TEXT,user_id INTEGER,title TEXT,surface TEXT,
      default_garden_id INTEGER,legacy_chat_session_id INTEGER,temporary INTEGER DEFAULT 0,buzz_room_id INTEGER,origin_label TEXT);
    INSERT INTO conversations(id,public_id,user_id,title,surface,default_garden_id) VALUES
      (1,'conv_one',1,'First chat','dashboard_terminal',NULL),(2,'conv_two',2,'Other account','dashboard_terminal',NULL),
      (3,'conv_garden',1,'Canonical garden','garden_chat',1);
    CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY,conversation_id INTEGER,client_message_id TEXT,
      role TEXT,content TEXT,status TEXT,metadata TEXT,updated_at TEXT);
    CREATE VIEW conversation_message_reads AS SELECT * FROM conversation_messages;
    INSERT INTO conversation_messages VALUES
      (1,1,NULL,'assistant','A completed answer','complete',NULL,'2026-10-10 10:00:00'),
      (2,2,NULL,'assistant','Private to account two','complete',NULL,'2026-10-10 10:01:00'),
      (3,3,NULL,'assistant','Garden answer','complete',NULL,'2026-10-10 10:02:00');`);
  ensureChatNotificationSchema(db);return db;
}

test('an entirely seen inbox restores real history without replaying banners',()=>{
  const db=database();try {
    assert.deepEqual(listPendingChatNotifications(db,1),[]);
    dismissChatNotifications(db,1,[1,3]);
    initializeNotificationHistory(db,1,[]);
    const history=listNotificationHistory(db,1);
    assert.deepEqual(history.map(item=>item.id),['chat-notification:msg_3','chat-notification:msg_1']);
    assert.ok(history.every(item=>item.read));
    assert.deepEqual(listPendingChatNotifications(db,1),[]);
    assert.deepEqual(listNotificationHistory(db,2),[]);
    assert.deepEqual(history[0].target,{surface:'dashboard_terminal',chatId:'conv_garden'});
    assert.equal(listRecentChatNotifications(db,1).some(item=>item.id==='msg_2'),false);
  } finally {db.close();}
});

test('one alert for desktop work, real discoveries and briefs, with live bot names even in older history', t => {
  const db = database();
  t.after(() => db.close());
  listPendingChatNotifications(db, 1);
  db.exec(`UPDATE conversations SET title='Last question?',origin_label='Primary' WHERE id=1;
    UPDATE conversations SET title='A generated title',origin_label='Bot' WHERE id=3;
    CREATE TABLE bot_chats(user_id,bot_id,conversation_id);
    CREATE TABLE conversation_bots(user_id,id,name);
    INSERT INTO bot_chats VALUES(1,'helper',3);
    INSERT INTO conversation_bots VALUES(2,'helper','Other owner'),(1,'helper','Sage');
    INSERT INTO conversation_messages VALUES
      (4,1,'desktop','user','What do I bring?','complete',NULL,'2026-10-10 11:00:00'),
      (5,1,'desktop','assistant','Your lab book.','complete',NULL,'2026-10-10 11:00:01'),
      (6,1,'external-event-6','assistant','Phone summary','complete','{"externalMessagingKind":"notification","noticeKind":"chat_response"}','2026-10-10 11:00:02'),
      (7,1,'external-event-7','assistant','Morning!','complete','{"externalMessagingChannel":"telegram","initiativeBrief":true}','2026-10-10 11:00:03'),
      (8,1,'external-event-8','assistant','A discovery','complete','{"externalMessagingChannel":"telegram","initiativeFindingId":7}','2026-10-10 11:00:04'),
      (9,3,'desktop-2','assistant','Could not finish','failed',NULL,'2026-10-10 11:00:05'),
      (10,1,'whatsapp-phone','assistant','Reply on phone','complete',NULL,'2026-10-10 11:00:06'),
      (11,1,'external-outbound-11','assistant','Approval copy','complete','{"noticeKind":"chat_approval"}','2026-10-10 11:00:07'),
      (12,1,'external-event-12','assistant','Question copy','complete','{"noticeKind":"chat_question"}','2026-10-10 11:00:08'),
      (13,3,'run-a','user','Does my plot need units?','complete',NULL,'2026-10-10 11:00:09'),
      (14,3,'run-b','user','An unrelated question','complete',NULL,'2026-10-10 11:00:10'),
      (15,3,'run-a','assistant','Yes.','complete',NULL,'2026-10-10 11:00:11');`);
  const pending = listPendingChatNotifications(db, 1);
  assert.deepEqual(pending.map(r => [r.id, r.chatTitle]), [['msg_5','Bread'], ['msg_7','Bread'], ['msg_8','Bread'], ['msg_9','Sage'], ['msg_15','Sage']]);
  assert.equal(pending[0].taskPrompt,'What do I bring?');
  assert.equal(pending.at(-1).taskPrompt,'Does my plot need units?');
  const previous = pending.map(r => ({...notificationHistoryItem(r), message:'An old question?'}));
  for (const id of [6,10,11,12]) previous.push({...previous[0],id:'chat-notification:msg_'+id,notificationId:'msg_'+id});
  saveNotificationHistory(db,1,previous);
  db.exec("UPDATE conversation_bots SET name='Atlas' WHERE user_id=1");
  assert.deepEqual(listNotificationHistory(db,1).map(r=>[r.notificationId,r.message]),
    [['msg_15','Atlas'],['msg_9','Atlas'],['msg_8','Bread'],['msg_7','Bread'],['msg_5','Bread']]);
  assert.equal(db.prepare("SELECT count(*) FROM conversation_messages").pluck().get(),15);
});

test('reading a notification retains it; clearing cannot be undone by stale delivery or bootstrap',()=>{
  const db=database();try {
    const record=listRecentChatNotifications(db,1).find(item=>item.id==='msg_1');
    saveNotificationHistory(db,1,[notificationHistoryItem(record)]);
    markNotificationHistoryRead(db,1,[],{surface:'dashboard_terminal',chatId:'conv_one'});
    saveNotificationHistory(db,1,[notificationHistoryItem(record)]);
    assert.equal(listNotificationHistory(db,1)[0].read,true);
    clearNotificationHistory(db,2,['chat-notification:msg_1']);
    assert.equal(listNotificationHistory(db,1).length,1,'account isolation');
    clearNotificationHistory(db,1,['chat-notification:msg_1']);
    saveNotificationHistory(db,1,[notificationHistoryItem(record)]);
    initializeNotificationHistory(db,1,[]);
    assert.equal(listNotificationHistory(db,1).some(item=>item.id==='chat-notification:msg_1'),false);
    clearNotificationHistory(db,1,['toast:in-flight']);
    saveNotificationHistory(db,1,[parseDeliveredNotification({id:'toast:in-flight',message:'Late POST',type:'success'})]);
    assert.equal(listNotificationHistory(db,1).some(item=>item.id==='toast:in-flight'),false);
  }finally{db.close();}
});

test('plain internal deliveries persist and replaying them neither duplicates nor reorders them',()=>{
  const db=database();try{
    const first=parseDeliveredNotification({id:'toast:import',title:'Import complete',message:'3 notes added',type:'success'});
    first.updatedAt='2026-10-10T10:00:00Z';saveNotificationHistory(db,1,[first]);
    markNotificationHistoryRead(db,1,[first.id]);
    saveNotificationHistory(db,1,[{...first,updatedAt:'2026-10-10T11:00:00Z',read:false}]);
    const history=listNotificationHistory(db,1);
    assert.equal(history.length,1);assert.equal(history[0].read,true);assert.equal(history[0].updatedAt,'2026-10-10T10:00:00.000Z');
    assert.equal(parseDeliveredNotification({id:'chat-notification:msg_2',message:'Forged',type:'success'}),null);
    assert.equal(parseDeliveredNotification({id:'website:test',message:'Forged',type:'success'}),null);
  }finally{db.close();}
});
