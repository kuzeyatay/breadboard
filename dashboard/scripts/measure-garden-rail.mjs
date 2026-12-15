// Compare the sidebar response including the live query, row mapping, active
// checks and serialization. Exclude authentication and external services.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { transformSync } from "esbuild";
import Database from "better-sqlite3";
import { indexedAssistantVersions } from "../src/lib/conversations/garden-chat-window-store.ts";

const source = readFileSync(new URL("../src/app/api/chat-sessions/route.ts", import.meta.url), "utf8");
const { code } = transformSync(
  source.slice(source.indexOf("function readLatestAssistantVersions("), source.indexOf("function reconcilePreDispatchTurns(")) +
  source.slice(source.indexOf("function readSessionSummaries("), source.indexOf("function readLinkedGardenChats(")),
  {loader:"ts"});
const factory = new Function("db", "indexedAssistantVersions", "process", `
  const reconcilePreDispatchTurns = () => {};
  const isChatHighlight = () => false;
  const summarizeConversationMessages = () => new Map([[2, {externalAgentActive:true}]]);
  const gardenChatOriginLabel = row => row.surface;
  ${code}
  return () => JSON.stringify(readSessionSummaries(1,1,1,"garden_chat"));
`);
const summary = values => {
  const sorted = [...values].sort((a,b) => a - b);
  return { p50: (sorted[9]+sorted[10])/2, p95:sorted[18], max:sorted.at(-1) };
};
const round = value => Number(value.toFixed(4));
function trial(sessions, messages, kind) {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
      INSERT INTO users VALUES (1,'test'),(2,'other');
      CREATE TABLE conversations(id INTEGER PRIMARY KEY, public_id TEXT, pinned_at TEXT,
        highlight TEXT, temporary INTEGER, archived_at TEXT, origin_label TEXT, surface TEXT);
      CREATE TABLE chat_sessions(id INTEGER PRIMARY KEY, user_id INTEGER, cluster_id INTEGER,
        conversation_id INTEGER, title TEXT, created_at TEXT, updated_at TEXT, history_surface TEXT, page_key TEXT);
      CREATE TABLE chat_messages(id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL,
        order_index INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, tool_calls TEXT,
        created_at TEXT NOT NULL, runtime_status TEXT, runtime_error TEXT);
      CREATE INDEX idx_chat_messages_session_order ON chat_messages(session_id,order_index);
      CREATE TABLE hermes_runtime_sessions(id INTEGER PRIMARY KEY, chat_session_id INTEGER);
      CREATE TABLE hermes_runs(runtime_session_id INTEGER, status TEXT);
      INSERT INTO hermes_runtime_sessions VALUES(1,1);
      INSERT INTO hermes_runs VALUES(1,'active');
      INSERT INTO chat_sessions VALUES(10000,2,1,NULL,'excluded',0,0,'garden_chat','');
    `);
    const chat = db.prepare("INSERT INTO chat_sessions VALUES(?,1,1,?,'sample',1,?,'garden_chat','')");
    const conversation = db.prepare("INSERT INTO conversations VALUES(?,? ,NULL,NULL,0,NULL,NULL,'garden_chat')");
    const message = db.prepare("INSERT INTO chat_messages VALUES(NULL,?,?,?,?,?,'2026-07-14 08:42:22',?,?)");
    db.transaction(() => {
      for (let id = 1; id <= sessions; id++) {
        chat.run(id, id, id);
        conversation.run(id, String(id));
        for (let pos = 0; pos < messages; pos++) {
          const answer = pos % 2 && kind !== "unanswered";
          const blank = kind === "blankTail" && pos >= messages - 6;
          message.run(id, pos, answer ? "assistant" : "user",
            blank ? " " : (answer ? "🌱".repeat(512) : "x".repeat(64)),
            answer ? "y".repeat(256) : null, id === 3 && pos === messages - 1 ? "pending" : "complete",
            id === 4 ? "failed" : null);
        }
      }
    })();
    const make = mode => factory(db,indexedAssistantVersions,{env:{ BREADBOARD_GARDEN_INDEXED_REVISIONS:mode }});
    const control = make("0"), indexed = make("1");
    const reference = control();
    assert.equal(indexed(), reference);
    assert.equal(make(undefined)(), reference);
    const rows = JSON.parse(reference);
    assert.equal(rows.length, sessions);
    for (const row of rows) {
      assert.equal(row.isOwn, true);
      assert.equal(row.active, row.id <= 2 || (row.id === 3 && messages > 0));
    }
    const repeats = messages * sessions > 2048 ? 2 : 12;
    const series = [];
    for (let step = 0; step < 20; step++) {
      const pair = {};
      for (const fn of step % 2 ? [control,indexed] : [indexed,control]) {
        const start = performance.now();
        let body;
        for (let i = 0; i < repeats; i++) body = fn();
        const ms = (performance.now() - start) / repeats;
        assert.equal(body, reference);
        pair[fn === control ? "control" : "indexed"] = round(ms);
      }
      series.push(pair);
    }
    const result = { sessions,messages,kind,repeats,series,control:summary(series.map(p=>p.control)),
      indexed:summary(series.map(p=>p.indexed)) };
    console.log(sessions, messages, kind, result.control, result.indexed);
    return result;
  } finally { db.close(); }
}

const cases = [[1,0,"empty"],[1,2,"short"],[8,8,"short"],[32,32,"typical"],
  [32,256,"long"],[8,64,"unanswered"],[12,64,"blankTail"],[256,4,"wide"]];
const results = cases.map(row=>trial(...row));
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify({units:"ms", results},null,2)+"\n", {flag:"wx"});
