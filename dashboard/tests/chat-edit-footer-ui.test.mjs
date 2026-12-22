import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import Database from "better-sqlite3";
import { chatEditUndoRows, chatFilePatch, ensureChatEditsSchema, listChatFileChanges, recordChatFileChange } from "../src/lib/agent-edits/chat-edit-store.ts";
import { undoChatFileChanges } from "../src/lib/agent-edits/chat-edit-undo.ts";
import { writeWorkspaceFile } from "../src/lib/hermes/workspace-files.ts";

test("the Interactive UI switch controls code reviews in Terminal, side chat and PDF replies", { timeout: 90_000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(),"chat-review-browser-"));
  const db = new Database(":memory:");
  t.after(() => {db.close(); fs.rmSync(workspace,{recursive:true,force:true});});
  db.exec("CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY, conversation_id INTEGER, client_message_id TEXT, role TEXT); INSERT INTO conversation_messages VALUES(1,1,'workspace','assistant')");
  ensureChatEditsSchema(db);
  const savedContent = "export const double = n => n * 2;\n";
  writeWorkspaceFile(workspace,{path:"src/double.ts",content:savedContent},
    change => recordChatFileChange(db,1,"workspace",{...change,fileKey:path.join(workspace,change.path)}));
  const fixture = `
    import React, { useState } from "react";
    import {createRoot} from "react-dom/client";
    import AgentRuntimePanel from "./src/app/components/hermes/agent-runtime-panel";
    import {InlineSelectionAnswerPopover} from "./src/app/components/chat-text-selection-ui";
    import SettingsInteractiveUi from "./src/app/components/settings-interactive-answers";
    function App() {
      const [state, set] = useState(window.initialChat);
      window.showChat = set;
      if (state.selectionAnswer) return <InlineSelectionAnswerPopover anchor={{left:10,top:10,width:100,height:15,right:110,bottom:25}}
        draftId="selection-review" persistDraft={false} pending={false} initialEditing={false} question={state.selectionAnswer.question}
        answer={state.selectionAnswer.answer} onClose={()=>{}} onDelete={()=>{}} />;
      return <><SettingsInteractiveUi /><AgentRuntimePanel {...state} activities={[]} input="" onInputChange={()=>{}} onSubmit={()=>{}} onAbort={()=>{}}
        pendingPermission={null} onPermissionDecision={()=>{}} error={null} model="test" models={[]} /></>;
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
    let switches = {};
    let editReads = 0;
    let activeEditReads = 0;
    let liveSummary = {filesChanged: 0, additions: 0, deletions: 0};
    const liveStyle = fs.readFileSync(path.join(root,"src/app/globals.css"),"utf8")
      .match(/^(?::root\[data-theme="dark"\] )?\.bb-live-code-[a-z-]+\s*\{[^}]*\}/gm).join("\n");
    await page.addInitScript(initial => { window.initialChat = initial; }, chat);
    await page.route("http://localhost:53148/**", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/") return route.fulfill({ contentType:"text/html; charset=utf-8", body:`<!doctype html><meta charset="utf-8"><style>${liveStyle}</style><div id="root"></div><script src="/app.js"></script>` });
      if (url.pathname === "/app.js") return route.fulfill({contentType:"text/javascript; charset=utf-8",body:bundle.outputFiles.find(file => file.path.endsWith(".js")).text});
      if (url.pathname === "/api/assistant-preferences") {
        if (route.request().method() === "PATCH") switches = { ...switches, ...route.request().postDataJSON().switches };
        return route.fulfill({json:{switches}});
      }
      if (url.pathname === "/api/agent-edits") return route.fulfill({ json: url.searchParams.has("path") ? {patch:"+repository change"} :
        {files:[{path:"worker.ts",status:"modified",additions:1,deletions:0}]} });
      if (url.pathname === "/api/chat-edits" && url.searchParams.get("conversationId") === chat.sessionId) {
        if (url.searchParams.get("live") === "draft-turn") {
          activeEditReads++;
          return route.fulfill({json: {summary: liveSummary}});
        }
        if (route.request().method() === "POST") {
          const {editIds} = route.request().postDataJSON();
          return route.fulfill({ json: undoChatFileChanges([workspace], chatEditUndoRows(db,1,editIds)) });
        }
        editReads++;
        return route.fulfill({json:url.searchParams.has("edit") ? {patch:chatFilePatch(db,1,Number(url.searchParams.get("edit")))} : {files:listChatFileChanges(db,1, key => key.startsWith(workspace))}});
      }
      return route.fulfill({json:{ files:[], settings:{}, models:[], sessions:[], messages:[], artifacts:[] }});
    });
    await page.goto("http://localhost:53148/");
    assert.deepEqual(errors,[]);
    await page.waitForFunction(() => typeof window.showChat === "function", null, {timeout: 5000});
    const show = state => page.evaluate(s => window.showChat(s), state);
    const reviews = page.getByRole("button",{name:/^View (changes|code)$/});
    const settings = page.getByRole("region", {name:"Interactive UI"});
    const codeWidgets = settings.getByRole("switch", {name:"Code change widgets"});
    await page.getByText("Here is the implementation.", {exact:true}).first().waitFor();
    assert.equal(await codeWidgets.getAttribute("aria-checked"), "false");
    assert.equal(await settings.getByRole("switch", {name:"Interactive answers"}).getAttribute("aria-checked"), "true");
    assert.equal(await reviews.count(), 0);
    assert.equal(editReads, 0);
    await codeWidgets.click();
    await reviews.waitFor();
    assert.equal(switches.codeChangeWidgets, true);
    for (const props of [{}, {sideChat:true}, {compact:true,surface:"dashboard_terminal"}]) {
      await show({...chat,...props});
      await page.getByText("Code in this reply",{exact:true}).waitFor();
      assert.equal(await reviews.count(), 1);
    }
    await page.getByRole("button",{name:"python",exact:true}).click();
    assert.equal(await page.locator("section pre").last().innerText(),"print(12)");
    await page.reload();
    await page.getByText("Code in this reply",{exact:true}).waitFor();
    const pending = { ...chat, connection:"streaming", runState:"running", messages:pair("draft-turn","Write a Python script.",code) };
    await show(pending);
    await reviews.waitFor({state:"detached"});
    const live = page.locator(".bb-live-code-changes-pill");
    await live.waitFor({state:"detached"});
    liveSummary = {filesChanged: 1, additions: 27, deletions: 0};
    await live.filter({hasText:"1 file changed +27 -0"}).waitFor();
    const foreground = () => live.evaluate(el => [el, ...el.querySelectorAll("span")].map(item => getComputedStyle(item).color));
    assert.deepEqual(await foreground(), ["rgb(74, 74, 74)", "rgb(74, 74, 74)", "rgb(8, 116, 72)", "rgb(174, 40, 40)"]);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    assert.deepEqual(await foreground(), ["rgb(185, 185, 185)", "rgb(185, 185, 185)", "rgb(69, 214, 141)", "rgb(255, 95, 95)"]);
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    liveSummary = {filesChanged: 2, additions: 28, deletions: 4};
    await live.filter({hasText:"2 files changed +28 -4"}).waitFor();
    await codeWidgets.click();
    await live.waitFor({state:"detached"});
    const stoppedReads = activeEditReads;
    await codeWidgets.click();
    await live.waitFor();
    assert.ok(activeEditReads > stoppedReads);
    await show({...pending, connection:"idle",runState:"idle"});
    await live.waitFor({state:"detached"});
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
    const savedFile = path.join(workspace,"src/double.ts");
    fs.writeFileSync(savedFile, "later edit");
    await page.getByRole("button",{name:"Undo",exact:true}).click();
    const retryUndo = page.getByRole("button",{name:"Retry undo",exact:true});
    await retryUndo.waitFor();
    assert.equal(fs.readFileSync(savedFile,"utf8"), "later edit");
    await page.getByText(/No files were reverted/).waitFor();
    fs.writeFileSync(savedFile, savedContent);
    await retryUndo.click();
    await page.getByText("Reverted 1 file.",{exact:true}).waitFor();
    assert.equal(fs.existsSync(savedFile), false);
    await codeWidgets.click();
    await reviews.waitFor({state:"detached"});
    assert.equal(switches.codeChangeWidgets, false);
    await page.reload();
    await codeWidgets.waitFor();
    assert.equal(await codeWidgets.getAttribute("aria-checked"), "false");
    assert.equal(await reviews.count(), 0);
    await codeWidgets.click();
    await reviews.waitFor();
    await show({...chat,sessionId:"conv_other",messages:pair("handback","Read this file.",code)});
    await reviews.waitFor({state:"detached"});
    await show({selectionAnswer:{question:"Write a Python script.",answer:code}});
    await page.getByText("Code in this reply",{exact:true}).waitFor();
    await show({selectionAnswer:{question:"Explain this example.",answer:code}});
    await reviews.waitFor({state:"detached"});
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
