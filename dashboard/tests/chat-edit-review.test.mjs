import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import Database from "better-sqlite3";
import { attributedAgentEdits, captureAgentEditsSnapshot, summarizeAgentEdits, summarizeLiveAgentEdits, agentEditPatch, undoAgentEdits } from "../scripts/runtime-v2-agent-edits-executor.mjs";
import { chatFilePatch, ensureChatEditsSchema, listChatFileChanges, recordChatFileChange } from "../src/lib/agent-edits/chat-edit-store.ts";
import { beginCommandEdits, commandWriteTargets } from "../src/lib/agent-edits/command-edits.ts";
import { repositoryEditReceipt, replyCodeFiles, turnReviewSources } from "../src/lib/agent-edits/turn-review.ts";
import { ingestClaudeEvent } from "../src/lib/claude-code-agent/run-manager.ts";
import { ingestCodexEvent } from "../src/lib/codex/run-manager.ts";
import { ingestOpenCodeEvent } from "../src/lib/opencode/run-manager.ts";
import { ingestClaudeFrame } from "../src/lib/ruflo/run-manager.ts";
import { patchWorkspaceFile, readWorkspaceFile, writeWorkspaceFile } from "../src/lib/hermes/workspace-files.ts";

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-edit-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("workspace changes survive reload, merge repeated writes, and stay with the assistant that made them", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-edit-db-"));
  const dbPath = path.join(root, "store.db");
  let db = new Database(dbPath);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, client_message_id TEXT, role TEXT);
    INSERT INTO conversation_messages VALUES(1,1,'turn','user'),(2,1,'turn','assistant'),(3,1,'followup','assistant'),(4,2,'turn','assistant');`);
  ensureChatEditsSchema(db);
  const save = change => recordChatFileChange(db, 1, "turn", change);
  const file = "src/café.ts";
  writeWorkspaceFile(root, { path: file, content: "return 1;\n" }, save);
  patchWorkspaceFile(root, { path: file, find: "1", replace: "2" }, save);
  readWorkspaceFile(root, { path: file });
  writeWorkspaceFile(root, { path: "notes.md", content: "A report with code examples." }, save);
  writeWorkspaceFile(root, { path: file, content: "return 2;\n" }, save);
  assert.throws(() => patchWorkspaceFile(root, { path: file, find: "missing", replace: "3" }, save));
  assert.throws(() => writeWorkspaceFile(root, { path: "../outside.py", content: "no" }, save));
  db.close();
  db = new Database(dbPath);
  const [edit] = listChatFileChanges(db, 1);
  assert.deepEqual(listChatFileChanges(db, 1), [{ id: edit.id, clientMessageId: "turn", path: file, status: "added", additions: 1, deletions: 0 }]);
  assert.match(chatFilePatch(db, 1, edit.id), /\+return 2;/);
  assert.equal(chatFilePatch(db, 2, edit.id), undefined);
  assert.deepEqual(listChatFileChanges(db, 2), []);
  const secondRoot = { path: file, fileKey: "another-directory/" + file, before: "return 2;\n", after: "return 4;\n" };
  save(secondRoot);
  assert.equal(listChatFileChanges(db, 1).length, 2, "same relative path in a different working directory has a separate baseline");
  save({ ...secondRoot, before: secondRoot.after, after: secondRoot.before });
  const next = change => recordChatFileChange(db, 1, "followup", change);
  patchWorkspaceFile(root, { path: file, find: "2", replace: "3" }, next);
  patchWorkspaceFile(root, { path: file, find: "3", replace: "2" }, next);
  assert.deepEqual(listChatFileChanges(db, 1), [edit], "a turn with no net change has no footer");
  db.prepare("DELETE FROM conversation_messages WHERE id=2").run();
  assert.deepEqual(listChatFileChanges(db, 1), []);
});

test("direct commands measure private workspace outputs, including deletes, renames and changes before a failed exit", t => {
  const root = directory(t);
  fs.writeFileSync(path.join(root, "old.py"), "print(1)");
  const changes = [];
  const end = beginCommandEdits("node generator.cjs", root, root, [], change => changes.push(change));
  const program = "const f=require('fs'); f.renameSync('old.py','new.py'); f.writeFileSync('receipt.txt','ok'); process.exitCode=1";
  assert.throws(() => execFileSync(process.execPath, ["-e", program], { cwd: root, windowsHide: true }));
  end();
  assert.deepEqual(changes.sort((a,b) => a.path.localeCompare(b.path)), [
    { path: "new.py", before: null, after: "print(1)" }, { path: "old.py", before: "print(1)", after: null },
  ]);
});

test("shared directories only compare known literal write targets and preserve other editors' changes", t => {
  const shared = directory(t), isolated = directory(t);
  const changes = [];
  const track = command => beginCommandEdits(command, shared, isolated, [], change => changes.push(change));
  const noop = track('echo "Set-Content unrelated.ts"');
  fs.writeFileSync(path.join(shared, "unrelated.ts"), "other editor");
  noop();
  const end = track("Set-Content -LiteralPath 'my file.py' -Value 'print(1)'");
  fs.writeFileSync(path.join(shared, "my file.py"), "print(1)");
  fs.writeFileSync(path.join(shared, "unrelated.ts"), "later revision");
  end();
  assert.deepEqual(changes, [{ path: "my file.py", before: null, after: "print(1)" }]);
  for (const cmd of ['echo "> nope.ts"', 'Get-Content code.ts', 'git diff -- code.ts', 'pytest', 'Set-Content data.json x']) {
    assert.deepEqual(commandWriteTargets(cmd), [], cmd);
  }
  assert.deepEqual(commandWriteTargets('powershell.exe -NoProfile -Command "Set-Content -Path script.py 1"'), ["script.py"]);
  assert.deepEqual(commandWriteTargets("bash -lc 'git mv old.ts new.ts; touch a.py b.py'"), ["old.ts","new.ts","a.py","b.py"]);
  assert.deepEqual(commandWriteTargets("sed -i 's/a/b/' src/a.js"), ["src/a.js"]);
  assert.deepEqual(commandWriteTargets("echo hello # > untouched.ts"), []);
  assert.deepEqual(commandWriteTargets("cat <<'EOF' > my.py\necho > ignored.ts\nEOF"), ["my.py"]);
});

test("only native successful Claude write receipts supply code changes", () => {
  const changes = [];
  const run = { sequence: 0, events: [], toolNames: new Map(), toolCount: 0, recordChange: change => changes.push(change) };
  function call(name, receipt, is_error = false) {
    ingestClaudeEvent(run, { type: "assistant", message: { content: [{ type: "tool_use", id: "call", name, input: { file_path: "main.py" } }] } });
    ingestClaudeEvent(run, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call", is_error }] }, tool_use_result: receipt });
  }
  const receipt = { type: "create", filePath: "main.py", content: "print(1)" };
  call("Write", receipt);
  call("Edit", { filePath: "main.py", originalFile: "print(1)", oldString: "1", newString: "2" });
  call("Write", receipt, true);
  call("Read", receipt);
  call("Write", { ...receipt, filePath: "wrong.py" });
  assert.deepEqual(changes, [
    { path: "main.py", before: null, after: "print(1)" }, { path: "main.py", before: "print(1)", after: "print(2)" },
  ]);
});

test("native Codex, OpenCode and Ruflo reports attribute writes and ignore failed edits and reads", () => {
  const run = {sequence:0, toolCount:0, events:[], pendingTools:new Map(), seenTools:new Set()};
  const codex = item => ingestCodexEvent(run,{type:"item.completed",item});
  codex({type:"file_change",status:"completed",changes:[{path:"direct.ts",kind:"update"}]});
  codex({type:"file_change",status:"failed",changes:[{path:"denied.ts",kind:"update"}]});
  const openCode = (tool,state) => ingestOpenCodeEvent(run,{type:"tool_use",part:{tool,state}});
  openCode("apply_patch",{status:"completed",metadata:{files:[{filePath:"old.py",movePath:"new.py"}]}});
  openCode("read",{status:"completed",input:{filePath:"read.ts"}});
  openCode("edit",{status:"error",input:{filePath:"denied.ts"}});
  for (const [id,name,failed] of [["one","Write",false],["two","Read",false],["three","Edit",true]]) {
    ingestClaudeFrame(run,{type:"assistant",message:{content:[{type:"tool_use",id,name,input:{file_path:id+".rs"}}]}});
    ingestClaudeFrame(run,{type:"user",message:{content:[{type:"tool_result",tool_use_id:id,is_error:failed,content:"result"}]}});
  }
  assert.deepEqual(run.events.filter(e=>e.type==="tool.completed").flatMap(e=>e.payload.reviewPaths ?? []),["direct.ts","old.py","new.py","one.rs"]);
});

test("repository review and Undo include only the reported paths, even with concurrent code edits", t => {
  const root = directory(t);
  execFileSync("git", ["init", "-q", root], { windowsHide: true });
  const mine = "café [1].py";
  fs.writeFileSync(path.join(root, mine), "before\n");
  fs.writeFileSync(path.join(root, "old.ts"), "old\n");
  fs.writeFileSync(path.join(root, "linked.ts"), "original\n");
  const before = captureAgentEditsSnapshot(root);
  fs.writeFileSync(path.join(root, mine), "after\n");
  fs.unlinkSync(path.join(root, "old.ts"));
  fs.writeFileSync(path.join(root, "new.ts"), "new\n");
  fs.writeFileSync(path.join(root, "other.ts"), "other chat\n");
  fs.writeFileSync(path.join(root, "linked.ts"), "changed\n");
  const targets = new Set([path.join(root, mine), "old.ts", "new.ts", "linked.ts"]);
  assert.deepEqual(summarizeLiveAgentEdits(root, before, targets), { filesChanged: 4, additions: 3, deletions: 3 });
  assert.equal(execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", windowsHide: true }), "");
  fs.unlinkSync(path.join(root, "new.ts"));
  assert.deepEqual(summarizeLiveAgentEdits(root, before, targets), { filesChanged: 3, additions: 2, deletions: 3 });
  fs.writeFileSync(path.join(root, "new.ts"), "new\n");
  const after = captureAgentEditsSnapshot(root);
  for (const targets of [new Set(), new Set(["never-written.ts"])]) {
    assert.equal(attributedAgentEdits(root, before, after, targets), null);
  }
  const ref = attributedAgentEdits(root, before, after, targets);
  assert.deepEqual(summarizeAgentEdits(root, ref).files.map(f => f.path).sort(), [mine, "linked.ts", "new.ts", "old.ts"]);
  assert.match(agentEditPatch(root, ref, mine), /-before\r?\n\+after/);
  fs.writeFileSync(path.join(root, mine), "subsequent edit\n");
  const outside = path.join(directory(t), "linked-copy.ts");
  fs.linkSync(path.join(root,"linked.ts"), outside);
  const undo = undoAgentEdits(root, ref);
  assert.deepEqual(undo.skipped.sort(), [mine, "linked.ts"]);
  assert.equal(fs.readFileSync(outside,"utf8"), "changed\n");
  assert.deepEqual(undo.restored.sort(), ["new.ts", "old.ts"]);
  assert.equal(fs.readFileSync(path.join(root, "other.ts"), "utf8"), "other chat\n");
});

test("multiple delegated receipts belong to the hand-back, even on failure, and never leak to a follow-up or goal", () => {
  const ask = { role: "user", content: "Fix the parser" };
  const handBack = { role: "user", content: "Worker result", internalAgentContinuation: true };
  const reply = { role: "assistant", content: "Finished" };
  const worker = { ...reply, delegatedAgentRun: true, externalAgentOutcome: "failed", codexRun: { runId: "one", gardenSlug: "lab" },
    externalAgentEdits: { before: "a".repeat(40), after: "b".repeat(40) } };
  const other = { ...worker, codexRun: undefined, rufloRun: { runId: "two", gardenSlug: "lab" } };
  assert.deepEqual(turnReviewSources([ask, reply, handBack, worker], 1), [reply, worker], "a stopped worker without a hand-back is reviewed on its launcher");
  assert.deepEqual(turnReviewSources([ask, reply, handBack, worker, handBack, reply], 1), [reply]);
  const messages = [ask, worker, handBack, other, handBack, reply, ask, reply];
  assert.deepEqual(turnReviewSources(messages, 5).map(repositoryEditReceipt).filter(Boolean).map(r => r.runId), ["one", "two"]);
  assert.deepEqual(turnReviewSources(messages, 7), [reply]);
  assert.deepEqual(turnReviewSources([ask, worker, { ...handBack, goalContinuation: true }, reply], 3), [reply]);
  assert.equal(repositoryEditReceipt({ ...worker, externalAgentEdits: { before: "old", after: "bad" } }), null);
});

test("reply-only previews require authored code and a coding request", () => {
  const code = "**main.py**\n\n~~~python\nprint(1)\n~~~";
  for (const q of ["Write a Python script.", "Fix main.py", "Can you implement binary search in Rust?", "Implement binary search.", "Give me a Python script."]) {
    assert.equal(replyCodeFiles(q, code)[0]?.path, "main.py", q);
  }
  for (const q of ["What does this code do?", "Explain how to write Python code", "Do not write any code",
    "Write a poem about code", "Review the Python script", "Run the tests", "Write a tutorial about Python", "Write a summary of foo.ts"]) {
    assert.deepEqual(replyCodeFiles(q, code), [], q);
  }
  assert.deepEqual(replyCodeFiles("Fix this script:\n\n" + code, code), []);
  assert.equal(replyCodeFiles("Fix `main.py`.", "~~~main.py\nprint(2)\n~~~")[0]?.path, "main.py");
  assert.equal(replyCodeFiles("Write CSS for this button", "1. Add the style\n\n   ~~~css\n   .button { color: red }\n   ~~~")[0]?.path,"css");
  for (const answer of ["I changed main.py", "~~~text\nbuild output\n~~~", "~~~json\n{}\n~~~", "~~~python\n\n~~~"]) {
    assert.deepEqual(replyCodeFiles("Write a Python script", answer), []);
  }
});
