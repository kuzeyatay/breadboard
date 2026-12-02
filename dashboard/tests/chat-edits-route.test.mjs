import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureChatEditsSchema, recordChatFileChange } from "../src/lib/agent-edits/chat-edit-store.ts";

test("the chat review endpoint scopes file lists and lazy patches to the signed-in conversation owner", async t => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE conversations(id INTEGER PRIMARY KEY, public_id TEXT, user_id INTEGER, surface TEXT);
    CREATE TABLE chat_sessions(id INTEGER PRIMARY KEY, user_id INTEGER, conversation_id INTEGER);
    CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, client_message_id TEXT, role TEXT);
    INSERT INTO conversations VALUES(1,'conv_one',7,'garden_chat'),(2,'conv_two',9,'garden_chat'),(3,'conv_three',7,'garden_chat');
    INSERT INTO chat_sessions VALUES(42,7,1),(43,9,2);
    INSERT INTO conversation_messages VALUES(1,1,'turn','assistant'),(2,2,'turn','assistant');`);
  ensureChatEditsSchema(db);
  recordChatFileChange(db, 1, "turn", {path:"main.py",before:null,after:"print(7)"});
  recordChatFileChange(db, 2, "turn", {path:"secret.py",before:null,after:"print(9)"});
  globalThis.chatReviewRouteDb = db;
  globalThis.chatReviewUser = 7;
  const stub = source => ({url:"data:text/javascript," + encodeURIComponent(source), shortCircuit:true});
  const hook = registerHooks({resolve(specifier, context, next) {
    if (specifier === "next/server") return stub("export const NextResponse=Response");
    if (specifier.endsWith("/db.ts")) return stub("export default globalThis.chatReviewRouteDb");
    if (specifier.endsWith("/server-auth.ts")) return stub(`export class RouteError extends Error {
      constructor(status,msg){super(msg);this.status=status;} }
      export async function requireUserId(){if(!globalThis.chatReviewUser)throw new RouteError(401,'Unauthorized');return globalThis.chatReviewUser;}`);
    if (specifier.startsWith("@/")) return next(new URL("../src/"+specifier.slice(2), import.meta.url).href, context);
    return next(specifier,context);
  }});
  t.after(() => {hook.deregister(); db.close(); delete globalThis.chatReviewRouteDb; delete globalThis.chatReviewUser;});
  const {GET} = await import("../src/app/api/chat-edits/route.ts");
  const get = query => GET(new Request("http://localhost/api/chat-edits?"+query));
  const list = await get("conversationId=conv_one");
  assert.equal(list.status,200);
  assert.match(list.headers.get("cache-control"),/private, no-store/);
  const {files} = await list.json();
  assert.deepEqual(files.map(f=>f.path),["main.py"]);
  assert.deepEqual(await (await get("chatSessionId=42")).json(),{files});
  assert.match((await (await get("chatSessionId=42&edit="+files[0].id)).json()).patch,/\+print\(7\)/);
  for (const q of ["conversationId=conv_two","chatSessionId=43","conversationId=conv_three&edit="+files[0].id,"conversationId=conv_one&edit=2"]) {
    assert.equal((await get(q)).status,404,q);
  }
  assert.equal((await get("")).status,400);
  globalThis.chatReviewUser = null;
  assert.equal((await get("conversationId=conv_one")).status,401);
});
