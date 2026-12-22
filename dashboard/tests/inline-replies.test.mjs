import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import { issueCapabilityToken } from "../src/lib/hermes/capability-token.ts";
import { inlineReplyContext, readInlineReply, readThread } from "../src/lib/conversations/inline-replies.ts";
import { composeRecentConversationContext } from "../src/lib/conversations/recent-context.ts";
import { appendMessageReply, chatTextSelectionQuestionPrompt, selectionResponseExcerpt, wholeMessageReply } from "../src/lib/chat-text-selection.ts";
import { quartzAssistantSelectionQuestionPrompt } from "../src/lib/quartz-assistant-selection.ts";

const anchor = (sourceMessageId,quote) => ({
  mode:"inline",sourceMessageId,id:"inline:0",quote,start:0,end:quote.length,
});
function pair(n,question,answer,textSelection,meta={}) {
  return ["user","assistant"].map((role,k)=>({
    role, id:n*2+k+100, order_index:n*2+k, content:k?answer:question, status:"complete",
    client_message_id:"key-"+n, conversation_id:7, surface:"garden_chat",
    metadata:JSON.stringify(k?{}:{textSelection,...meta}),
  }));
}
const long = "x".repeat(11_999)+"🍐"+"private middle "+"w".repeat(12_456);
const question = "Why does that bucket sink?";
function setup(){
  const rows=[
    ...pair(0,"Water or sand?", "A full bucket.",undefined),
    ...pair(1,"Why is it heavy?", "The weight "+"of the sand. ".repeat(200), anchor("key-0","full bucket")),
    ...pair(2,"Which color?",long, anchor("web:example","paint mixtures")),
    ...pair(3,"How does this work?", "The scales. ".repeat(200), anchor("msg_103","weight")),
    ...pair(4,"What about this?", "The weight falls. ".repeat(200),anchor("key-3","scales")),
    ...pair(5,"Is it the same?", "The bucket. ".repeat(200),anchor("msg_107","calibration")),
    ...pair(6,"Describe each type", "The last reply. ".repeat(200),anchor("web:other","stripes")),
  ];
  const history={messages:rows,selection:anchor("client:key-3:assistant","scales"),conversationId:7,before:14};
  return {rows,history};
}

test("a whole reply used as a writing source travels once and a different copy is never substituted",()=>{
  const rows=pair(1,"What happened?",long);
  const selection={...anchor("msg_103",long),wholeMessage:true,mode:"chat"};
  const history={messages:rows,selection,conversationId:7,before:4};
  const request="Rewrite the full essay, keeping every example.";
  const {messages}=inlineReplyContext(rows,request,history,true);
  assert.equal(messages[0],rows[0]);
  assert.ok(messages[1].content.length < 100);
  assert.match(chatTextSelectionQuestionPrompt(request,selection),/private middle/);
  assert.equal(rows[1].content,long);
  for (const change of [{sourceMessageId:"msg_104"},{quote:long.slice(0,-1)},{wholeMessage:undefined}]) {
    assert.equal(inlineReplyContext(rows,request,{...history,selection:{...selection,...change}},true).messages,rows);
  }
  assert.equal(inlineReplyContext(rows,request,history,false).messages,rows);
});

test("a reply stack travels once and reopens only while all of its saved quotes match", t => {
  const {db} = fixture(t);
  const {rows, history} = setup();
  const first = wholeMessageReply("msg_103", rows[3].content);
  const second = wholeMessageReply("client:key-3:assistant", rows[7].content);
  const selection = appendMessageReply(first, second);
  const {messages, thread} = inlineReplyContext(rows, question, {...history, selection}, true);
  assert.ok(messages[3].content.length < 100 && messages[7].content.length < 100);
  assert.equal(messages[5], rows[5]);
  const request = chatTextSelectionQuestionPrompt(question, selection);
  assert.equal(quartzAssistantSelectionQuestionPrompt(question, "", selection), request);
  assert.ok(request.includes(first.quote) && request.includes(second.quote));
  const update = db.prepare("UPDATE conversation_messages SET metadata=? WHERE id=114");
  update.run(JSON.stringify({textSelection:selection}));
  const open = () => readThread(db, 9, 7, "key-7", thread, "selection");
  assert.equal(open().text, first.quote + "\n\n" + second.quote);
  update.run(JSON.stringify({textSelection:first}));
  assert.equal(open(), undefined);
});

test("Quartz and Terminal start with the actual step near a late highlight, even across Markdown markers",()=>{
  const quote="Scale changes when the map is printed";
  const answer="Other examples. ".repeat(1700)+"\n**Scale** changes when the map is printed. The road still spans 2 km.\n"+"Later examples. ".repeat(800);
  const selection={...anchor("msg_103",quote),start:21000,end:21000+quote.length};
  const rows=pair(1,"How to read this map?",answer);
  const history={messages:rows,selection,conversationId:7,before:4};
  const q="What about the scale bar?";
  const plan=inlineReplyContext(rows,q,history,true);
  assert.equal(plan.selectedSource,answer);
  assert.deepEqual(plan.references.map(x=>x.id),[103]);
  const value={requestId:"req",mode:"inline",sourceMessageId:selection.sourceMessageId,text:quote,sourceResponse:answer.slice(0,20000)};
  const quartz=quartzAssistantSelectionQuestionPrompt(q,value,selection,undefined,plan.selectedSource);
  const terminal=chatTextSelectionQuestionPrompt(q,selection,answer);
  const parse=text=>JSON.parse(text.split("\n").find(l=>l.startsWith("{")));
  for(const prompt of [quartz,terminal]){
    const data=parse(prompt);
    assert.equal(data.highlightedText,quote);
    assert.match(data.sourceResponse,/The road still spans 2 km/);
    assert.ok(data.sourceResponse.length<=2400);
    assert.ok(prompt.endsWith(q)||prompt.includes("\n"+q+"\n"));
  }
  assert.equal(parse(quartz).sourceResponse,parse(terminal).sourceResponse);
  const other=quartzAssistantSelectionQuestionPrompt(q,{...value,sourceMessageId:"other"},selection,undefined,answer);
  assert.doesNotMatch(other,/The road still spans 2 km/);
  assert.equal(inlineReplyContext(rows,"Quote the entire passage.",history,true).messages,rows);
  assert.equal(inlineReplyContext(rows,q,history,false).messages,rows);
});

test("repeated phrases use the selected neighbours and unmatched formulas retain the approximate position",()=>{
  const text="Value here: 1. "+"– ".repeat(3000)+"Value here: 99. Final column.";
  const selected={quote:"Value here",start:0,end:10,suffix:": 99."};
  const excerpt=selectionResponseExcerpt(text,selected);
  assert.match(excerpt,/Final column/);
  assert.doesNotMatch(excerpt,/Value here: 1/);
  assert.match(selectionResponseExcerpt(text,{quote:"∂",start:text.length-12,end:text.length-11}),/Final column/);
});

test("long side replies stay on their own branch without changing the saved conversation",()=>{
  const {rows,history}=setup();
  const before=structuredClone(rows);
  const {messages,references}=inlineReplyContext(rows,question,history,true);
  assert.deepEqual(rows,before);
  assert.deepEqual(references.map(x=>x.id),[105]);
  rows.forEach((row,i)=>{ if(row.id!==105)assert.equal(messages[i],row); });
  assert.match(messages[5].content,/memory_query mode="reply" query="105"/);
  assert.ok(messages[5].content.length<1100);
  assert.doesNotMatch(messages[5].content,/private middle/);
  const text=composeRecentConversationContext(messages,undefined,undefined,true);
  assert.match(text,/Which color/);
  assert.match(text,/memory_query/);
  assert.doesNotMatch(text,/private middle/);
  assert.equal(!!text.includes(references[0].revision),false);
  for (const q of ["Write an essay about these examples.","Why was the earlier example different?",
    "Explain in detail from the ground up.", "What did you say before?", "Compare the two answers."]) {
    assert.equal(inlineReplyContext(rows,q,history,true).messages,rows,q);
  }
  assert.equal(inlineReplyContext(rows,question,history,false).messages,rows);
  assert.equal(inlineReplyContext(rows,question,{...history,selection:null},true).messages,rows);
  assert.equal(inlineReplyContext(rows,question,{...history,selection:anchor("missing","x")},true).messages,rows);
});

test("nearby topic, invalid metadata, unfinished, agent, private or short history stays untouched",()=>{
  const {rows,history}=setup();
  for(const meta of [{internalAgentContinuation:true},{delegatedAgentRun:true},{personalContextAllowed:false},
    {chatCoordination:{}},{goalContinuation:true},{scheduledChatReceipt:{}},{textSelection:anchor("pdf:another","the blue bucket can sink")}]) {
    const input=rows.map((r,i)=>i===4?{...r,metadata:JSON.stringify({...JSON.parse(r.metadata),...meta})}:r);
    assert.deepEqual(inlineReplyContext(input,question,{...history,messages:input},true).references,[],JSON.stringify(meta));
  }
  for(const edit of [{status:"pending"},{metadata:"{"},{content:"private key "+long},
    {content:"short"},{conversation_id:8},{order_index:18}]){
    const changed=rows.map((r,i)=>i===5?{...r,...edit}:r);
    assert.equal(inlineReplyContext(changed,question,{...history,messages:changed},true).messages,changed);
  }
  const short=rows.map((r,i)=>i===5?{...r,content:"x".repeat(2600)}:{...r,content:"ok"});
  assert.equal(inlineReplyContext(short,question,{...history,messages:short},true).messages,short);
});

function fixture(t) {
  const db=new Database(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE conversations(id INTEGER PRIMARY KEY,user_id INTEGER,temporary INTEGER,buzz_room_id INTEGER,archived_at TEXT);
    INSERT INTO conversations VALUES (7,9,0,NULL,NULL),(8,9,0,NULL,NULL);
    CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY,conversation_id INTEGER,client_message_id TEXT,
      role TEXT,status TEXT,order_index INTEGER,content TEXT,metadata TEXT);
    CREATE VIEW conversation_message_reads AS SELECT * FROM conversation_messages;`);
  const {rows,history}=setup();
  const insert=db.prepare(`INSERT INTO conversation_messages VALUES (@id,@conversation_id,@client_message_id,@role,@status,@order_index,@content,@metadata)`);
  [...rows,...pair(7,question,"",history.selection)].forEach(r=>insert.run(r));
  db.exec("UPDATE conversation_messages SET status='pending' WHERE id=115");
  const {references,thread}=inlineReplyContext(rows,question,history,true);
  return {db,references,thread};
}

test("after compaction the exact request, selection and recent exchanges reopen in bounded chunks",t=>{
  const {db,thread}=fixture(t);
  const open=query=>readThread(db,9,7,"key-7",thread,query);
  assert.equal(open("request").text,question);
  assert.equal(open("selection").text,"scales");
  assert.equal(open("104").text,"Which color?");
  const index=open("index");
  assert.deepEqual(index.entries.map(x=>x.query),["request","selection",...Array.from({length:12},(_,i)=>String(102+i))]);
  assert.equal(open("105").nextQuery,"105@11999");
  assert.equal(open("105@12000"),undefined);
  const first=open("105"), second=open(first.nextQuery), third=open(second.nextQuery);
  assert.ok(first.text+second.text+third.text===long);
  assert.doesNotMatch(JSON.stringify(thread),/Which color|private middle|scales|bucket/);
  const {rows,history}=setup();
  assert.equal(inlineReplyContext(rows,question,history,false).thread,undefined);
  const selected=anchor("msg_103",long);
  const request="Combine these examples. "+long;
  const refs=inlineReplyContext(rows,request,{...history,selection:selected},true).thread;
  db.prepare("UPDATE conversation_messages SET content=?,metadata=? WHERE id=114").run(request,
    JSON.stringify({textSelection:{...selected,response:"Never show this unrelated answer"},reasoning:"never show this"}));
  const query=q=>readThread(db,9,7,"key-7",refs,q);
  for(const [key,text] of [["request",request],["selection",long]]){
    let seen="", cursor=key;
    for(let i=0;i<5 && cursor;i++){
      const piece=query(cursor);
      assert.ok(piece.text.length<=12_000);
      seen+=piece.text;
      cursor=piece.nextQuery;
    }
    assert.ok(seen===text);
  }
  assert.doesNotMatch(JSON.stringify(query("index")),/never show/i);
});

test("current-thread handles reject foreign, stale, protected, hidden and unpaired material",t=>{
  const {db,thread}=fixture(t);
  const open=(query,user=9,conversation=7,key="key-7")=>readThread(db,user,conversation,key,thread,query);
  for(const value of ["100","101","114","115","999","-1","Chat 7","index@3","105@0","selection@90","request@99999999","105@1@2"]) {
    assert.equal(open(value),undefined,value);
  }
  assert.equal(open("request",8),undefined);
  assert.equal(open("request",9,8),undefined);
  assert.equal(open("request",9,7,"key-2"),undefined);
  const change=(sql,check)=>{
    db.exec("SAVEPOINT edit");
    db.exec(sql);
    check();
    db.exec("ROLLBACK TO edit; RELEASE edit");
  };
  for(const sql of [
    "UPDATE conversations SET temporary=1","UPDATE conversations SET buzz_room_id=4",
    "UPDATE conversations SET archived_at='now'","UPDATE conversation_messages SET status='aborted' WHERE id=115",
    "UPDATE conversation_messages SET content='edited' WHERE id=114",
    `UPDATE conversation_messages SET metadata='{"personalContextAllowed":false}' WHERE id=114`,
    `UPDATE conversation_messages SET metadata='{"internalAgentContinuation":true}' WHERE id=115`,
    "UPDATE conversation_messages SET metadata='{' WHERE id=114",
  ]) change(sql,()=>assert.equal(open("index"),undefined,sql));
  change(`UPDATE conversation_messages SET metadata='{"textSelection":{"quote":"changed"}}' WHERE id=114`,
    ()=>assert.equal(open("selection"),undefined));
  for(const sql of [
    "UPDATE conversation_messages SET status='aborted' WHERE id=105","DELETE FROM conversation_messages WHERE id=104",
    "UPDATE conversation_messages SET conversation_id=8 WHERE id=105","UPDATE conversation_messages SET order_index=30 WHERE id=105",
    "UPDATE conversation_messages SET content='changed' WHERE id=104","UPDATE conversation_messages SET content='changed' WHERE id=105",
    `UPDATE conversation_messages SET metadata='{"personalContextAllowed":false}' WHERE id=105`,
    `UPDATE conversation_messages SET metadata='{"delegatedAgentRun":true}' WHERE id=104`,
  ]) change(sql,()=>{
    assert.equal(open("105"),undefined,sql);
    assert.ok(!open("index").entries.some(entry=>["104","105"].includes(entry.query)));
  });
  const {rows,history}=setup();
  const privateText="password value";
  db.prepare("UPDATE conversation_messages SET content=? WHERE id=105").run(privateText);
  const updated=rows.map(r=>r.id===105?{...r,content:privateText}:r);
  const refs=inlineReplyContext(updated,question,history,true).thread;
  assert.equal(readThread(db,9,7,"key-7",refs,"105"),undefined);
});

test("reopen only the version shortened in the same user's current run, including through page boundaries",t=>{
  const {db,references}=fixture(t);
  const open=(query,refs=references,user=9,conversation=7,key="key-7")=>readInlineReply(db,user,conversation,key,refs,query);
  const first=open("105");
  assert.equal(first.nextQuery,"105@11999");
  const second=open(first.nextQuery);
  assert.ok(second.text.startsWith("🍐"));
  const last=open(second.nextQuery);
  assert.equal(last.nextQuery,undefined);
  assert.equal(first.text+second.text+last.text,long);
  for(const key of ["", "104","107","115","105@12000","105@999999","105@-1","1.05","105x"])assert.equal(open(key),undefined);
  assert.equal(open("105",[]),undefined);
  assert.equal(open("105",references,8),undefined);
  assert.equal(open("105",references,9,8),undefined);
  assert.equal(open("105",references,9,7,"key-1"),undefined);
  for(const sql of [
    "UPDATE conversations SET temporary=1","UPDATE conversations SET buzz_room_id=8","UPDATE conversations SET archived_at='today'",
    "UPDATE conversation_messages SET status='cancelled' WHERE id=105",
    "UPDATE conversation_messages SET metadata='bad json' WHERE id=104",
    `UPDATE conversation_messages SET metadata='{"personalContextAllowed":false}' WHERE id=104`,
    "UPDATE conversation_messages SET content='other' WHERE id=105",
    "UPDATE conversation_messages SET content='password' WHERE id=104",
    "DELETE FROM conversation_messages WHERE id=105",
  ]){
    db.exec("SAVEPOINT edit");
    db.exec(sql);
    assert.equal(open("105"),undefined,sql);
    db.exec("ROLLBACK TO edit; RELEASE edit");
  }
});

test("the reply tool is scoped to the enabled turn and cannot fall back to a general history search", async t=>{
  const {db,references,thread}=fixture(t);
  const state=globalThis.__replyTool={
    db,session:{id:5,user_id:9,conversation_id:7,surface:"dashboard_terminal"},
    run:{clientMessageId:"key-7",tools:{memory_query:true},personalize:true,inlineReplies:references,thread},
    enabled:true,temporary:false,events:[],token:null,
  };
  t.after(()=>{delete globalThis.__replyTool;});
  const stubs={
    "next/server":"export const NextResponse=Response;",
    "@/lib/db":"export default globalThis.__replyTool.db;",
    "@/lib/hermes/tool-service-auth.ts":"export const capabilityForInternalToolRequest=()=>globalThis.__replyTool.token;",
    "@/lib/hermes/route-helpers.ts":`export class ApiError extends Error {
       constructor(status,code,message){super(message);this.status=status;this.code=code;}
     }
     export const apiErrorResponse=e=>Response.json({error:e.code},{status:e.status??500});
     export const requireEnabled=()=>{};
     export const readJsonBody=req=>req.json();`,
    "@/lib/hermes/runtime-store.ts":`export const getRuntimeSessionById=id=>id===5&&globalThis.__replyTool.session;
      export const runtimeExternalSessionId=()=>"test-session";
      export const getHermesUserSettings=()=>({composerSwitches:{personalize:globalThis.__replyTool.enabled}});
      export const recordAuditEvent=e=>globalThis.__replyTool.events.push(e);`,
    "@/lib/hermes/run-store.ts":`export const getActiveRuntimeRun=()=>globalThis.__replyTool.run;
      export const parseRuntimeRunDispatch=x=>x;`,
    "@/lib/conversations/store.ts":`export const conversationIsTemporary=()=>globalThis.__replyTool.temporary;
      export const getConversationById=()=>({});`,
    "@/lib/conversations/memory-tools.ts":"export const runMemoryTool=()=>{throw Error('wrong mode')};",
    "@/lib/memory-tree/query.ts":"export const memoryQuery=()=>{throw Error('wrong mode')};",
    "@/lib/personal-context/resolve.ts":"export const resolvePersonalContext=()=>null;",
    "@/lib/personal-context/secondary.ts":"export const secondaryContext=()=>null;",
    "@/lib/conversations/history-recall-expansion.ts":"export const backgroundExpansion=()=>null;",
  };
  const result=await build({
    entryPoints:["src/app/api/hermes/tools/memory/query/route.ts"],absWorkingDir:path.resolve(import.meta.dirname,".."),
    bundle:true,write:false,platform:"node",format:"cjs",packages:"external",
    plugins:[{name:"reply-fixture",setup(builder){
      builder.onResolve({filter:/.*/}, args=>Object.hasOwn(stubs,args.path)?{path:args.path,namespace:"test"}:undefined);
      builder.onLoad({filter:/.*/,namespace:"test"},args=>({contents:stubs[args.path],loader:"js"}));
    }}],
  });
  const route={exports:{}};
  new Function("require","module","exports",result.outputFiles[0].text)(createRequire(import.meta.url),route,route.exports);
  const token=(userId=9,conversationId=7,tool="memory_query")=>issueCapabilityToken({
    userId,conversationId,surface:"dashboard_terminal",breadboardSessionId:"5",hermesSessionId:"test-session",allowedTools:[tool],
  });
  const call=(query="105",mode="reply")=>route.exports.POST(new Request("http://localhost/api/hermes/tools/memory/query",{
    method:"POST",body:JSON.stringify({args:{mode,query,conversation_id:8,inlineReplies:references,thread}}),
  }));
  const read=async (q,mode)=>{
    const response=await call(q,mode);
    assert.equal(response.status,200);
    return (await response.json()).data;
  };
  assert.equal((await call()).status,403);
  state.token=token(9,8);
  assert.equal((await call()).status,403);
  state.token=token(9,7,"garden_search");
  assert.equal((await call()).status,403);
  state.token=token(8);
  assert.equal((await read()).text,undefined);
  assert.equal((await read("request","thread")).text,undefined);
  state.token=token();
  assert.equal((await read("request","thread")).text,question);
  assert.equal((await read("selection","thread")).text,"scales");
  assert.equal((await read("index","thread")).entries.length,14);
  assert.doesNotMatch(JSON.stringify(state.events),/scales|bucket|Which color/);
  const first=await read();
  assert.equal(first.text,long.slice(0,11999));
  assert.ok((await read(first.nextQuery)).text.includes("private middle"));
  assert.equal((await read("107")).text,undefined);
  assert.doesNotMatch(JSON.stringify(state.events),/private middle|105@11999|xxxx/);
  const run=state.run;
  for(const unavailable of [null,{...run,tools:{}},{...run,inlineReplies:[],thread:undefined},{...run,personalize:false},
    {...run,clientMessageId:"not-in-chat"}]){
    state.run=unavailable;
    assert.equal((await read()).text,undefined);
    assert.equal((await read("request","thread")).text,undefined);
  }
  state.run=run;
  state.enabled=false;
  assert.equal((await read()).text,undefined);
  assert.equal((await read("request","thread")).text,undefined);
  state.enabled=true;
  state.temporary=true;
  assert.equal((await read()).text,undefined);
  assert.equal((await read("request","thread")).text,undefined);
  state.temporary=false;
  db.prepare("UPDATE conversation_messages SET metadata=? WHERE client_message_id=?")
    .run(JSON.stringify({personalContextAllowed:false}),"key-7");
  assert.equal((await read()).text,undefined);
});
