import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureChatEditsSchema, recordChatFileChange } from "../src/lib/agent-edits/chat-edit-store.ts";

test("the chat review endpoint scopes edits and Undo to the owner and can retry conflicts", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-edits-undo-"));
  const workspace = path.join(root, "first");
  fs.mkdirSync(workspace);
  const main = path.join(workspace, "main.py");
  const existing = path.join(workspace, "existing.ts");
  const deleted = path.join(workspace, "deleted.py");
  fs.writeFileSync(main, "print(7)");
  fs.writeFileSync(existing, "someone else\n");
  const originalHermesRoot = process.env.HERMES_ROOT;
  process.env.HERMES_ROOT = root;
  t.after(() => {
    if (originalHermesRoot === undefined) delete process.env.HERMES_ROOT;
    else process.env.HERMES_ROOT = originalHermesRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE conversations(id INTEGER PRIMARY KEY, public_id TEXT, user_id INTEGER, surface TEXT);
    CREATE TABLE chat_sessions(id INTEGER PRIMARY KEY, user_id INTEGER, conversation_id INTEGER);
    CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, client_message_id TEXT, role TEXT, status TEXT, metadata TEXT);
    CREATE VIEW conversation_message_reads AS SELECT * FROM conversation_messages;
    CREATE TABLE hermes_runtime_sessions(id INTEGER, conversation_id INTEGER, user_id INTEGER, workspace_key TEXT, active_directory TEXT);
    INSERT INTO conversations VALUES(1,'conv_one',7,'garden_chat'),(2,'conv_two',9,'garden_chat'),(3,'conv_three',7,'garden_chat');
    INSERT INTO chat_sessions VALUES(42,7,1),(43,9,2);
    INSERT INTO hermes_runtime_sessions VALUES(10,1,7,'first',NULL);
    INSERT INTO conversation_messages VALUES(1,1,'turn-test','assistant','pending',NULL),(2,2,'turn-test','assistant','pending',NULL);`);
  ensureChatEditsSchema(db);
  recordChatFileChange(db, 1, "turn-test", {path:"main.py",fileKey:main,before:null,after:"print(7)"});
  recordChatFileChange(db, 2, "turn-test", {path:"secret.py",before:null,after:"print(9)"});
  recordChatFileChange(db, 1, "turn-test", {path:"existing.ts",fileKey:existing,before:"original\n",after:"agent edit\n"});
  recordChatFileChange(db, 1, "turn-test", {path:"deleted.py",fileKey:deleted,before:"print(12)\n",after:null});
  const outside = path.join(root, "outside.py");
  fs.writeFileSync(outside,"print(100)");
  recordChatFileChange(db, 1, "turn-test", {path:"outside.py",fileKey:outside,before:null,after:"print(100)"});
  const liveRunSummary = { filesChanged: 2, additions: 12, deletions: 1 };
  globalThis.chatReviewRouteDb = db;
  globalThis.chatReviewUser = 7;
  const stub = source => ({url:"data:text/javascript," + encodeURIComponent(source), shortCircuit:true});
  const hook = registerHooks({resolve(specifier, context, next) {
    if (specifier === "next/server") return stub("export const NextResponse=Response");
    if (specifier.endsWith("/db.ts")) return stub("export default globalThis.chatReviewRouteDb");
    if (specifier.endsWith("/runtime-v2/outer-agent-run.ts")) return stub(`export async function readOuterAgentRunView(kind,user,run){
      if (kind !== "codex" || user !== 7) throw new Error("unexpected run scope");
      return { terminal: run === "job_finished", events: [{payload:{liveCodeChanges:${JSON.stringify(liveRunSummary)}}}] };
    }`);
    if (specifier.endsWith("/server-auth.ts")) return stub(`export class RouteError extends Error {
      constructor(status,msg){super(msg);this.status=status;} }
      export async function requireUserId(){if(!globalThis.chatReviewUser)throw new RouteError(401,'Unauthorized');return globalThis.chatReviewUser;}`);
    if (specifier.startsWith("@/")) return next(new URL("../src/"+specifier.slice(2), import.meta.url).href, context);
    return next(specifier,context);
  }});
  t.after(() => {hook.deregister(); db.close(); delete globalThis.chatReviewRouteDb; delete globalThis.chatReviewUser;});
  const {GET, POST} = await import("../src/app/api/chat-edits/route.ts");
  const get = query => GET(new Request("http://localhost/api/chat-edits?"+query));
  const undo = (query, editIds) => POST(new Request("http://localhost/api/chat-edits?"+query, {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({editIds}),
  }));
  const list = await get("conversationId=conv_one");
  assert.equal(list.status,200);
  assert.match(list.headers.get("cache-control"),/private, no-store/);
  const {files} = await list.json();
  assert.deepEqual(files.map(f=>[f.path, f.canUndo ?? false]), [
    ["main.py", true], ["existing.ts", true], ["deleted.py", true], ["outside.py", false],
  ]);
  assert.ok(files.every(file => !("fileKey" in file)));
  assert.deepEqual(await (await get("chatSessionId=42")).json(),{files});
  assert.deepEqual(await (await get("chatSessionId=42&live=turn-test")).json(), {
    summary: { filesChanged: 4, additions: 3, deletions: 2 },
  });
  assert.deepEqual(await (await get("conversationId=conv_three&live=turn-test")).json(), { summary: null });
  assert.equal((await get("conversationId=conv_two&live=turn-test")).status, 404);
  db.prepare("UPDATE conversation_messages SET status='complete' WHERE id=1").run();
  assert.deepEqual(await (await get("chatSessionId=42&live=turn-test")).json(), { summary: null });
  for (const [runId, summary] of [["job_working", liveRunSummary], ["job_finished", null]]) {
    const metadata = { externalAgentOutcome: "running", externalAgentRun: {
      kind: "codex", runId, task: "Edit code", gardenSlug: "garden", repository: "repo",
    } };
    db.prepare("UPDATE conversation_messages SET metadata=? WHERE id=1").run(JSON.stringify(metadata));
    assert.deepEqual(await (await get("chatSessionId=42&live=turn-test")).json(), { summary });
  }
  assert.match((await (await get("chatSessionId=42&edit="+files[0].id)).json()).patch,/\+print\(7\)/);
  for (const q of ["conversationId=conv_two","chatSessionId=43","conversationId=conv_three&edit="+files[0].id,"conversationId=conv_one&edit=2"]) {
    assert.equal((await get(q)).status,404,q);
  }
  assert.equal((await get("")).status,400);
  assert.equal((await undo("conversationId=conv_one", [files[0].id, 2])).status,404);
  assert.equal((await undo("conversationId=conv_three", [files[0].id])).status,404);
  assert.equal(fs.readFileSync(main,"utf8"), "print(7)");
  const ids = files.map(file => file.id);
  assert.deepEqual(await (await undo("chatSessionId=42", ids)).json(), {
    restored:["deleted.py", "main.py"], skipped:["outside.py", "existing.ts"],
  });
  assert.equal(fs.existsSync(main), false);
  assert.equal(fs.readFileSync(existing,"utf8"), "someone else\n");
  assert.equal(fs.readFileSync(deleted,"utf8"), "print(12)\n");
  assert.equal(fs.readFileSync(outside,"utf8"), "print(100)");
  fs.writeFileSync(existing, "agent edit\n");
  assert.deepEqual(await (await undo("conversationId=conv_one", ids)).json(), {
    restored:["deleted.py", "existing.ts", "main.py"], skipped:["outside.py"],
  });
  assert.equal(fs.readFileSync(existing,"utf8"), "original\n");
  globalThis.chatReviewUser = null;
  assert.equal((await get("conversationId=conv_one")).status,401);
  assert.equal((await undo("conversationId=conv_one", ids)).status,401);
});
