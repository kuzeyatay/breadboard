import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import Database from "better-sqlite3";
import { chatFilePatch, ensureChatEditsSchema, listChatFileChanges, recordChatFileChange } from "../src/lib/agent-edits/chat-edit-store.ts";
import { writeWorkspaceFile } from "../src/lib/hermes/workspace-files.ts";

test("the Terminal, side chat and PDF transcript attach one review to the completed coding answer", { timeout: 90_000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(),"chat-review-browser-"));
  const db = new Database(":memory:");
  t.after(() => {db.close(); fs.rmSync(workspace,{recursive:true,force:true});});
  db.exec("CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, client_message_id TEXT, role TEXT); INSERT INTO conversation_messages VALUES(1,1,'workspace','assistant')");
  ensureChatEditsSchema(db);
  writeWorkspaceFile(workspace,{path:"src/double.ts",content:"export const double = n => n * 2;\n"},change => recordChatFileChange(db,1,"workspace",change));
  const fixture = `
    import React, { useState } from "react";
    import {createRoot} from "react-dom/client";
    import AgentRuntimePanel from "./src/app/components/hermes/agent-runtime-panel";
    import {InlineSelectionAnswerPopover} from "./src/app/components/chat-text-selection-ui";
    function App() {
      const [state, set] = useState(window.initialChat);
      window.showChat = set;
      if (state.selectionAnswer) return <InlineSelectionAnswerPopover anchor={{left:10,top:10,width:100,height:15,right:110,bottom:25}}
        draftId="selection-review" persistDraft={false} pending={false} initialEditing={false} question={state.selectionAnswer.question}
        answer={state.selectionAnswer.answer} onClose={()=>{}} onDelete={()=>{}} />;
      return <AgentRuntimePanel {...state} activities={[]} input="" onInputChange={()=>{}} onSubmit={()=>{}} onAbort={()=>{}}
        pendingPermission={null} onPermissionDecision={()=>{}} error={null} model="test" models={[]} />;
    }
    createRoot(document.getElementById("root")).render(<App/>);
  `;
  const bundle = await build({ stdin: { contents: fixture, resolveDir: root, loader: "tsx" }, bundle: true, write: false,
    format: "iife", platform: "browser", jsx: "automatic", outfile: "fixture.js", loader: { ".css": "empty" }, logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    plugins: [{ name: "next-host", setup(builder) {
      builder.onResolve({ filter: /^next\/(navigation|dynamic)$/ }, args => ({path:args.path, namespace:"test-host"}));
      builder.onLoad({filter:/.*/,namespace:"test-host"}, ({path}) => ({contents:path.endsWith("/dynamic")
        ? "export default () => () => null;"
        : "export const useRouter=()=>({push(){},replace(){},refresh(){}}),usePathname=()=> '/',useSearchParams=()=>new URLSearchParams(),useParams=()=>({});" }));
    } }],
  });
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({headless:true, ...(executablePath ? {executablePath} : {})});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(7_000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const message = (role, id, content, extra) => ({role, id: role + id, clientMessageId:id, content, ...extra});
    const pair = (id, q, a) => [message("user",id,q),message("assistant",id,a)];
    const code = "Here is the implementation.\n\n~~~python\nprint(12)\n~~~";
    const chat = {sessionId:"conv_review", createdSessionId:"conv_review", connection:"idle", runState:"idle",
      messages:[...pair("a","Write a Python script.",code), ...pair("b","Explain this Python script.",code)]};
    await page.addInitScript(initial => { window.initialChat = initial; }, chat);
    await page.route("http://localhost:53148/**", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/") return route.fulfill({ contentType:"text/html; charset=utf-8", body:'<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/app.js"></script>' });
      if (url.pathname === "/app.js") return route.fulfill({contentType:"text/javascript; charset=utf-8",body:bundle.outputFiles.find(file => file.path.endsWith(".js")).text});
      if (url.pathname === "/api/agent-edits") return route.fulfill({ json: url.searchParams.has("path") ? {patch:"+repository change"} :
        {files:[{path:"worker.ts",status:"modified",additions:1,deletions:0}]} });
      if (url.pathname === "/api/chat-edits" && url.searchParams.get("conversationId") === chat.sessionId) {
        return route.fulfill({json:url.searchParams.has("edit") ? {patch:chatFilePatch(db,1,Number(url.searchParams.get("edit")))} : {files:listChatFileChanges(db,1)}});
      }
      return route.fulfill({json:{ files:[], settings:{}, models:[], sessions:[], messages:[], artifacts:[] }});
    });
    await page.goto("http://localhost:53148/");
    assert.deepEqual(errors,[]);
    await page.waitForFunction(() => typeof window.showChat === "function", null, {timeout: 5000});
    const show = state => page.evaluate(s => window.showChat(s), state);
    const reviews = page.getByRole("button",{name:"Review",exact:true});
    for (const props of [{}, {sideChat:true}, {compact:true,surface:"dashboard_terminal"}]) {
      await show({...chat,...props});
      await page.getByText("Code in this reply",{exact:true}).waitFor();
      assert.equal(await reviews.count(), 1);
    }
    await page.getByRole("button",{name:"python",exact:true}).click();
    assert.equal(await page.locator("section pre").last().innerText(),"print(12)");
    await page.reload();
    await page.getByText("Code in this reply",{exact:true}).waitFor();
    const pending = { ...chat, connection:"streaming", runState:"running", messages:pair("draft","Write a Python script.",code) };
    await show(pending);
    await reviews.waitFor({state:"detached"});
    await show({...pending, connection:"idle",runState:"idle"});
    await reviews.waitFor();
    const handback = [
      message("user","task","Please fix the parser."),
      message("assistant","task","Worker result",{delegatedAgentRun:true,externalAgentOutcome:"completed",
        codexRun:{runId:"worker",gardenSlug:"lab"},externalAgentEdits:{before:"a".repeat(40),after:"b".repeat(40)}}),
      message("user","handback","Worker result",{internalAgentContinuation:true}),
      message("assistant","handback","The parser is fixed."),
    ];
    await show({...chat,messages:handback});
    await page.getByRole("button",{name:/worker.ts/}).click();
    await page.getByText("+repository change",{exact:true}).waitFor();
    assert.equal(await reviews.count(),1);
    const card = page.locator("section").filter({has:page.getByRole("button",{name:"Undo",exact:true})}).last();
    assert.equal(await card.evaluate(el => [...document.querySelectorAll("p")].some(p => p.textContent==="The parser is fixed." &&
      Boolean(p.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING))),true);
    await show({...chat,messages:[handback[0],{...handback[1],delegatedAgentRun:false,content:"Fixed directly."}]});
    await page.getByRole("button",{name:/worker.ts/}).waitFor();
    assert.equal(await reviews.count(),1,"a directly selected worker also has just one footer");
    await show({...chat,messages:pair("workspace","Please do that.","The helper is ready.")});
    await page.getByRole("button",{name:/double.ts/}).click();
    await page.getByText("+export const double = n => n * 2;",{exact:true}).waitFor();
    await show({...chat,sessionId:"conv_other",messages:pair("handback","Read this file.",code)});
    await reviews.waitFor({state:"detached"});
    await show({selectionAnswer:{question:"Write a Python script.",answer:code}});
    await page.getByText("Code in this reply",{exact:true}).waitFor();
    await show({selectionAnswer:{question:"Explain this example.",answer:code}});
    await reviews.waitFor({state:"detached"});
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
