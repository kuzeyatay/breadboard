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
const { withSelectionPair, selectionSourceAnswer, askHereThread } = await import("../src/lib/conversations/ask-here-thread.ts");
const { studyContinuity } = await import("../src/lib/conversations/study-context.ts");

test("a reused letter links two different roles on a lesson longer than the history window", t => {
  const db=new Database(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE conversation_message_reads(id INTEGER, conversation_id INTEGER, role TEXT,
    client_message_id TEXT, order_index INTEGER, content TEXT, status TEXT, metadata TEXT)`);
  const pair=(i,q,a,meta={})=>["user","assistant"].map((role,j)=>({
    id:101+i*2+j, conversation_id:7, role, client_message_id:"sample-trial-"+i, order_index:i*2+j,
    content:j?a:q, status:"complete", metadata:JSON.stringify(meta),
  }));
  const anchor=pair(0,"Write the original lesson.","One long explanation with many formulas.");
  for (const row of anchor) db.prepare(`INSERT INTO conversation_message_reads
    VALUES(@id,@conversation_id,@role,@client_message_id,@order_index,@content,@status,@metadata)`).run(row);
  const highlight=(sourceMessageId,quote)=>({id:"inline:t",mode:"inline",sourceMessageId,quote,start:0,end:quote.length});
  const selection=highlight("client:sample-trial-0:assistant","The sensor reads the first entry. y = x_1");
  const earlier=pair(20,"What  is g? We had a map earlier.","g gives the instantaneous rate.",
    {textSelection:highlight("msg_102","The state changes at dx/dt = g(x).")});
  const recent=[...Array.from({length:10},(_,i)=>pair(i+5,"Another question","Another answer")).flat(),...earlier];
  const current=(messages,q="What is g here?")=>studyContinuity(q,{messages,conversationId:7,before:42,selection});
  assert.equal(current(recent),"");
  const read=(id=7,before=42,key=selection.sourceMessageId)=>withSelectionPair(recent,id,before,key,db);
  const rows=read();
  assert.equal(rows.length,recent.length+2);
  assert.match(current(rows),/dx\/dt = g\(x\)/);
  assert.match(current(rows),/change in meaning/);
  assert.doesNotMatch(current(rows),/One long explanation/);
  assert.doesNotMatch(current(rows,"What is G here?"),/dx\/dt/);
  assert.equal(recent.length,22);
  assert.equal(read(8,42,"msg_102"),recent);
  assert.equal(read(7,1),recent);
  assert.equal(read(7,42,"pdf:102"),recent);
  assert.equal(withSelectionPair(rows,7,42,"sample-trial-0",db),rows);
  db.prepare("UPDATE conversation_message_reads SET metadata=? WHERE role='user'").run('{"personalContextAllowed":false}');
  assert.equal(read(),recent);
});

test("Ask here can start from an external passage without a chat message key", t=>{
  const db=new Database(":memory:");
  t.after(()=>db.close());
  for (const id of ["pdf:p1","web:https://example.test/","quartz:course","p1","My Notes.pdf:page:2","msg_"+"1".repeat(90)]) {
    assert.equal(selectionSourceAnswer(7,id,db),null,id);
    assert.deepEqual(askHereThread(7,id,db),[],id);
  }
  assert.throws(()=>selectionSourceAnswer(7,"valid-source-uuid",db),/no such table/);
});

test("automatic notation stays in the permitted Garden, skips machines and needs no index or expansion", t => {
  const db=fixture();
  t.after(()=>db.close());
  db.exec(`ALTER TABLE conversations ADD COLUMN archived_at TEXT;
    ALTER TABLE conversations ADD COLUMN hook_id INTEGER;
    ALTER TABLE conversations ADD COLUMN scheduled_chat_job_id INTEGER;
    ALTER TABLE conversation_messages ADD COLUMN client_message_id TEXT;
    INSERT INTO conversations (id,user_id,surface,updated_at,default_garden_id) VALUES(20,7,'garden_chat','2025-01-03',1);
    INSERT INTO conversation_messages(conversation_id,role,content,status,order_index,created_at,metadata,client_message_id) VALUES
    (20,'user','Explain membrane conductance.','complete',0,'2025-01-03','{}','pair'),
    (20,'assistant','Membrane conductance g = 4 nS.','complete',1,'2025-01-03','{}','pair');`);
  const q={ userId:7,conversationId:9,surface:"garden_chat",query:"What is membrane conductance?",gardenId:1,personalize:true };
  const result=(extra={})=>recall.earlierGardenNotation({...q,...extra},db);
  assert.match(result(),/g = 4 nS/);
  const short = {query:"Why?",selectedQuote:"The slide uses G for membrane conductance."};
  assert.match(result(short),/g = 4 nS/);
  for (const extra of [{userId:8},{gardenId:2},{personalize:false},{roomId:2},{internal:true},
    {query:"How? Only use this excerpt."},{query:"What is a magnetic pole?"},
    {selectedQuote:"The conductance is shown."},{selectedQuote:"My password is the membrane conductance."}]) {
    assert.equal(result({...short,...extra}),"");
  }
  for(const setting of [{gardenId:2},{userId:8},{gardenId:null},{conversationId:20},{personalize:false},
    {temporary:true},{internal:true},{roomId:5},{query:"What is conductance?"}]) assert.equal(result(setting),"");
  for (const [column,value] of [["temporary",1],["archived_at","2025-01-03"],["buzz_room_id",7],["hook_id",2],["scheduled_chat_job_id",3]]){
    db.exec("SAVEPOINT restricted");
    db.prepare(`UPDATE conversations SET ${column}=? WHERE id=20`).run(value);
    assert.equal(result(),"");
    db.exec("ROLLBACK TO restricted; RELEASE restricted");
  }
  for (const meta of ['{"personalContextAllowed":false}','{"internalAgentContinuation":true}','{"chatCoordination":{}}','broken']) {
    db.prepare("UPDATE conversation_messages SET metadata=? WHERE conversation_id=20 AND role='user'").run(meta);
    assert.equal(result(),"");
  }
  assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name='conversation_history_fts'").pluck().get(),0);
});

test("history indexing replaces changed terms and advances their stamps in one commit", t => {
  const db = fixture();
  t.after(() => db.close());
  const sync = () => recall.syncHistoryIndex(7, db);
  const hits = word => db.prepare(
    "SELECT rowid FROM conversation_history_fts WHERE conversation_history_fts MATCH ? ORDER BY rowid",
  ).pluck().all(word);
  db.exec(`
    INSERT INTO conversation_messages(id,conversation_id,role,content,status,order_index,created_at)
    VALUES (200, 1, 'user', 'saffron', 'complete', 2, '2025-01-01'),
           (201, 1, 'assistant', 'saffron', 'pending', 3, '2025-01-01'),
           (202, 1, 'user', '', 'complete', 4, '2025-01-01'),
           (203, 4, 'user', 'saffron', 'complete', 0, '2025-01-01');
  `);
  assert.equal(sync(), 7);
  assert.deepEqual(hits("saffron"), [200]);
  assert.equal(db.prepare("SELECT stamp FROM conversation_history_index_state WHERE message_id=200").pluck().get(), "2025-01-01");
  db.pragma("query_only = ON");
  assert.equal(sync(), 0);
  db.pragma("query_only = OFF");

  db.exec(`
    UPDATE conversation_messages SET status = 'complete' WHERE id = 201;
    UPDATE conversation_messages SET content = 'turmeric', updated_at = '2025-01-02' WHERE id = 200;
    CREATE TRIGGER interrupt_mark BEFORE UPDATE ON conversation_history_index_state
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END;
  `);
  assert.throws(sync, /interrupted/);
  assert.deepEqual(hits("saffron"), [200]);
  assert.deepEqual(hits("turmeric"), []);
  db.exec("DROP TRIGGER interrupt_mark");
  assert.equal(sync(), 2);
  assert.deepEqual(hits("saffron"), [201]);
  assert.deepEqual(hits("turmeric"), [200]);
  assert.equal(sync(), 0);

  db.prepare("UPDATE conversation_messages SET content = ?, updated_at = '2025-01-03' WHERE id=202")
    .run("coriander".padEnd(12_000, " ") + "saffron");
  assert.equal(sync(), 1);
  assert.deepEqual(hits("coriander"), [202]);
  assert.deepEqual(hits("saffron"), [201]);
  assert.equal(recall.syncHistoryIndex(8, db), 2);
  assert.deepEqual(hits("saffron"), [201, 203]);
});

test("indexing spans the small change list, the batch path and full SQLite ids", t => {
  const db = fixture();
  t.after(() => db.close());
  const sync = () => recall.syncHistoryIndex(7, db);
  sync();
  const insert = db.prepare(`
    INSERT INTO conversation_messages(id,conversation_id,role,content,status,order_index,created_at)
    VALUES (?,1,'assistant','lacquer','complete',?,'2025-01-01')
  `);
  let id = 9_007_199_254_740_993n;
  let order = 10;
  for (const size of [1, 63, 64, 65]) {
    for (let i = 0; i < size; i++) insert.run(id++, order++);
    assert.equal(sync(), size);
    assert.equal(sync(), 0);
    const last = db.prepare("SELECT max(rowid) FROM conversation_history_fts WHERE conversation_history_fts MATCH 'lacquer'")
      .pluck().safeIntegers().get();
    assert.equal(last, id - 1n);
  }
});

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
  assert.equal(recall.automaticHistoryMode("List me every type of marble in this box."), "none");
  assert.equal(recall.automaticHistoryMode("Explain the graph of I(t) from this diagram."), "none");
  assert.equal(recall.automaticHistoryMode("Use only this prompt. What did I order?"), "none");
  assert.equal(recall.automaticHistoryMode("Could you mute my speakers please?"), "none");
  assert.equal(recall.automaticHistoryMode("Turn my screen brightness down."), "none");
  assert.notEqual(recall.automaticHistoryMode("Which speakers did I order?"), "none");
  assert.notEqual(recall.automaticHistoryMode("Set my volume to what it was last time."), "none");
  assert.notEqual(recall.automaticHistoryMode("Pause my music and continue my earlier project."), "none");
  assert.notEqual(recall.automaticHistoryMode("What current did I choose for my lamp?"), "none");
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

test("the history matrix follows the selected user, model, changed rows and resets", async t => {
  const vectors = await import("../src/lib/conversations/history-vectors.ts");
  const file = path.join(process.env.BREADBOARD_DATA_DIR, "history-vectors.db");
  const database = new Database(file);
  const writer = new Database(file);
  t.after(() => { writer.close(); database.close(); fs.unlinkSync(file); });
  vectors.clearHistoryVectors(7, database);
  const add = writer.prepare("INSERT INTO conversation_history_vectors VALUES ('note', ?, ?, ?, 'now', ?)");
  const bytes = (...xs) => Buffer.from(Float32Array.from(xs).buffer);
  add.run(10, 7, "alpha", bytes(1, 0));
  add.run(11, 7, "alpha", bytes(0, 1));
  add.run(12, 7, "alpha", bytes(1));
  add.run(13, 7, "alpha", Buffer.alloc(3));
  add.run(14, 7, "beta", bytes(1, 0));
  add.run(15, 8, "alpha", bytes(1, 0));
  const find = (model, userId = 7) => vectors.vectorHistorySearch(userId, "question", {
    database, model, embed: async () => [[1, 0]],
  }).then(result => result.note);
  assert.deepEqual(await find("alpha"), [10, 11]);
  assert.deepEqual(await find("alpha", 8), [15]);
  assert.deepEqual(await find("beta"), [14]);
  assert.deepEqual(await find("missing"), []);
  assert.deepEqual(await find("alpha"), [10, 11]);
  // The scheduler, chat and notification workers all use this database.
  // Their commits must not reload the entire vector table.
  const reads = [];
  const prepare = database.prepare.bind(database);
  t.mock.method(database, "prepare", sql => {
    if (/SELECT item_id AS id, vector/.test(sql)) reads.push(sql);
    return prepare(sql);
  });
  writer.exec("CREATE TABLE unrelated(n INTEGER); INSERT INTO unrelated VALUES (1)");
  assert.deepEqual(await find("alpha"), [10, 11]);
  assert.equal(reads.length, 0);
  writer.exec("BEGIN; DELETE FROM conversation_history_vectors; ROLLBACK");
  assert.deepEqual(await find("alpha"), [10, 11]);
  assert.equal(reads.length, 0);
  writer.prepare("UPDATE conversation_history_vectors SET vector=? WHERE item_id=10").run(bytes(-1, 0));
  assert.deepEqual(await find("alpha"), [11, 10]);
  assert.equal(reads.length, 1, "only the changed kind reloads");
  writer.exec("UPDATE conversation_history_vectors SET kind='message' WHERE item_id=10");
  assert.deepEqual(await find("alpha"), [11]);
  assert.equal(reads.length, 3, "kind changes affect both matrices");
  database.exec("BEGIN");
  database.exec("DELETE FROM conversation_history_vectors WHERE kind='note' AND item_id=11");
  const tentative = find("alpha");
  database.exec("ROLLBACK");
  assert.deepEqual(await tentative, []);
  writer.exec("UPDATE conversation_history_vectors SET stamp='new' WHERE kind='note' AND item_id=11");
  assert.deepEqual(await find("alpha"), [11], "a reused version must not return rolled-back changes");
  database.exec("DELETE FROM conversation_history_vectors WHERE kind='note' AND item_id=11");
  assert.deepEqual(await find("alpha"), []);
  vectors.clearHistoryVectors(7, database);
  assert.deepEqual(await find("alpha"), []);
  assert.deepEqual(await find("alpha", 8), [15]);
});

test("history reads only the new vectors after a fill and preserves old rankings and tie order", async t => {
  const vectors = await import("../src/lib/conversations/history-vectors.ts");
  const file = path.join(process.env.BREADBOARD_DATA_DIR, "history-append.db");
  const database = new Database(file);
  const writer = new Database(file);
  t.after(() => { writer.close(); database.close(); fs.unlinkSync(file); });
  vectors.clearHistoryVectors(7, database);
  const add = writer.prepare(`
    INSERT INTO conversation_history_vectors(rowid, kind, item_id, user_id, model, stamp, vector)
    VALUES (?, 'note', ?, 7, 'alpha', 'now', ?)`);
  const bytes = x => Buffer.from(Float32Array.of(x, 0).buffer);
  const find = (embed = async () => [[1, 0]]) =>
    vectors.vectorHistorySearch(7, "question", { database, model: "alpha", embed }).then(r => r.note);
  const ids = Array.from({ length: 10 }, (_, i) => 20 - i);
  ids.forEach((id, i) => add.run(i + 2, id, bytes(1)));
  assert.deepEqual(await find(), ids);
  const prepare = database.prepare.bind(database);
  const reads = [];
  t.mock.method(database, "prepare", sql => {
    if (/SELECT item_id AS id, vector/.test(sql)) reads.push(sql.includes("rowid > ?") ? "tail" : "all");
    return prepare(sql);
  });
  const pending = Promise.withResolvers();
  const inFlight = find(() => pending.promise);
  add.run(12, 21, Buffer.alloc(3));
  add.run(13, 22, bytes(1));
  assert.deepEqual(await find(), [...ids, 22]);
  assert.deepEqual(reads.splice(0), ["tail"]);
  pending.resolve([[1, 0]]);
  assert.deepEqual(await inFlight, ids, "the previous query keeps its original snapshot");
  add.run(1, 23, bytes(1));
  assert.deepEqual(await find(), [23, ...ids, 22]);
  assert.deepEqual(reads.splice(0), ["tail", "all"], "out-of-order insertion");
  writer.prepare("UPDATE conversation_history_vectors SET vector=? WHERE item_id=23").run(bytes(-1));
  add.run(14, 24, bytes(1));
  assert.deepEqual(await find(), [...ids, 22, 24, 23]);
  assert.deepEqual(reads.splice(0), ["all"], "a mixed update and append must replace old scores");
  writer.exec("UPDATE conversation_history_vectors SET user_id=8 WHERE item_id=22");
  assert.deepEqual(await find(), [...ids, 24, 23]);
  assert.deepEqual(reads.splice(0), ["all"], "a change of owner removes the old entry");

  // Append into spare matrix capacity, then grow again. The older query
  // can finish after both and must still see its original prefix.
  const large = 2 ** 32 + 51;
  const previous = [...ids, 24];
  add.run(15, large, bytes(1));
  assert.deepEqual(await find(), [...previous, large, 23]);
  const waiting = Promise.withResolvers();
  const original = find(() => waiting.promise);
  add.run(16, 25, bytes(1));
  assert.deepEqual(await find(), [...previous, large, 25, 23]);
  add.run(17, 26, bytes(1));
  assert.deepEqual(await find(), [...previous, large, 25, 26, 23]);
  waiting.resolve([[1, 0]]);
  assert.deepEqual(await original, [...previous, large, 23]);
  assert.deepEqual(reads.splice(0), ["tail", "tail", "tail"]);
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
