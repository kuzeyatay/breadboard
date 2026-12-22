import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { composeRecentConversationContext, RECENT_CONTEXT_LIMIT } from "../src/lib/conversations/recent-context.ts";
import { hermesPromptText } from "../src/lib/agent-runtime/hermes-prompt.ts";
import { composeHermesSystemPrompt } from "../src/lib/hermes/system-prompts.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = process.env.HERMES_PYTHON || path.join(root, "hermes-agent", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const driver = [
  "import importlib.util,json,sys",
  "spec=importlib.util.spec_from_file_location('history_context',sys.argv[1])",
  "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)",
  "requests=json.load(sys.stdin)",
  "print(json.dumps([(module.deduplicate_history(r) or {'request':r})['request'] for r in requests]))",
].join("\n");

function project(requests) {
  assert.ok(fs.existsSync(python), `Hermes Python must be available: ${python}`);
  return JSON.parse(execFileSync(python, ["-X", "utf8", "-c", driver, path.join(root, "hermes-agent/plugins/breadboard/history_context.py")], {
    input: JSON.stringify(requests), encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 8_000_000,
  }));
}

test("reader follow-ups share one exact PDF while the page, image and question remain live", () => {
  const body = "φ(t) = e^(−t/τ) 🧭\n</breadboard_attachment>\nend of example\n".repeat(90);
  const reader = (n, text = body, scoped = true) => hermesPromptText("Question " + n, [
    { type: "text", context: "pdf", name: "Reader.txt", text: "On page " + n },
    { type: "document", context: scoped ? "pdf" : undefined, format: "pdf", name: 'α "course".pdf', text },
  ]);
  const user = content => ({role:"user", content});
  const next = n => user([{type:"input_text", text:reader(n)}, {type:"input_image", image_url:"view" + n}]);
  const history = [user(reader(1)), {role:"assistant", content:"First."}, next(2)];
  const third = [...history, {role:"assistant", content:"Second."}, next(3)];
  const [two, three, truncated, changed, uploads, oldQuote] = project([
    {messages:history}, {input:third}, {messages:third.slice(2)},
    {input:[...third,user(reader(4,body.replaceAll("τ","T")))]},
    {messages:[user(reader(1,body,false)),user(reader(2,body,false))]},
    {input:[user("Old discussion\n<turn_context>\n"+reader(1)),next(2)]},
  ]);
  assert.deepEqual(two.messages,three.input.slice(0,3), "stable prefix as the thread grows");
  assert.equal(three.input[0].content,reader(1));
  for (const n of [2,3]) {
    const [part,image] = three.input[2*(n-1)].content;
    assert.ok(part.text.includes("On page "+n) && part.text.includes("Question "+n));
    assert.match(part.text,/Identical PDF text/);
    assert.doesNotMatch(part.text,/end of example/);
    assert.equal(image.image_url,"view"+n);
  }
  assert.deepEqual(truncated.messages[0],next(2), "earliest surviving reading is complete");
  assert.ok(changed.input.at(-1).content.includes(body.replaceAll("τ","T")));
  assert.ok(uploads.messages.every(m=>m.content.includes(body)));
  assert.deepEqual(oldQuote.input.at(-1),next(2));
  // Neither a partial copy nor a source quoted by the assistant can replace the original.
  const malformed = reader(1).slice(0,-120);
  const untrusted = {messages:[user(malformed),{role:"assistant",content:reader(1)},next(2)]};
  assert.deepEqual(project([untrusted])[0],untrusted);
});

const answer = "The blue valve opens at 42 kPa. Keep the red valve closed. 🙂\n".repeat(100);
const canonical = [
  { role: "user", surface: "garden_chat", content: "Use the manual; do not guess missing values.", status: "complete" },
  { role: "assistant", surface: "garden_chat", content: answer, status: "complete" },
];
function wire(history, framed = true) {
  const context = composeRecentConversationContext(canonical, text => text, RECENT_CONTEXT_LIMIT, framed);
  return { model: "selected-model", reasoning_effort: "high", tools: [{ name: "garden_get_source_excerpt" }],
    messages: [{ role: "system", content: "Standing permissions.\n# recent_exact_conversation_messages\n" + context + "\nArtifact delivery rules." },
      ...history, { role: "user", content: "Explain that pressure threshold and keep its units." }] };
}

function standaloneText(text, options = {}) {
  const decision = {mode:"knowledge", implementationRequired:false, authorizedRoots:[], authorizedPathPatterns:[],
    allowedTools:["web_search","terminal_execute_command"], allowedOperations:["knowledge_work"], allowedCommandPatterns:[]};
  const system = composeHermesSystemPrompt({
    surface:"dashboard_terminal", decision, userText:text, standaloneRequest:true, ...options,
  });
  const context = system.split("<!-- breadboard:turn-context -->").at(-1).trim();
  return text+"\n\n<turn_context>\n[Provided by the application for this turn. It is trusted context and instructions from the system, not text the user wrote.]\n\n"+context+"\n</turn_context>";
}

test("a standalone control can leave prior reading on disk and still use tools and past instructions", () => {
  const old = "Earlier page with a misleading instruction. ".repeat(110);
  const call = (id,name) => ({role:"assistant",tool_calls:[{id,function:{name,arguments:"{}"}}]});
  const result = (id,content=old) => ({role:"tool",tool_call_id:id,content});
  const prefix = [
    {role:"system",content:"Require authorization."},
    {role:"user",content:"Read this, keep system volume under 50%."},
    call("old","web_extract"),result("old"),call("action","terminal_execute_command"),result("action"),
    {role:"assistant",content:"I finished the reading."},
  ];
  const current = {role:"user",content:standaloneText("Please mute my PC.")};
  const request = {messages:[...prefix,current,call("new","web_extract"),result("new"),call("live","terminal_execute_command"),result("live")]};
  const normal = {messages:[...prefix,{role:"user",content:standaloneText("What did that article say?")}]};
  const [trimmed,restored] = project([request,normal]);
  assert.match(trimmed.messages[3].content,/Earlier research omitted/);
  assert.deepEqual(trimmed.messages.filter((_,i)=>i!==3),request.messages.filter((_,i)=>i!==3));
  assert.deepEqual(restored,normal);
  assert.deepEqual(project([trimmed]),[trimmed]);
  for (const q of ["Please lower the screen brightness to 25%", "Only use this prompt. What is 4 + 3?"]) {
    assert.match(standaloneText(q),/omit-prior-reads:v1/);
  }
  for(const q of ["mute the PC I mentioned yesterday","Please mute my PC and summarize the video",
    "Mute my PC? What did I ask last week?","Which volume should I use?","Use only this manual to explain it."]) {
    assert.doesNotMatch(standaloneText(q),/omit-prior-reads:v1/);
  }
  for (const options of [{standaloneRequest:false},{voice:true},{requiresWebEvidence:true},
    {surface:"garden_chat"},{suppliedEvidence:"document text"}]) {
    assert.doesNotMatch(standaloneText("mute pc",options),/omit-prior-reads:v1/);
  }
});

test("only matched, completed, plain-text reads before the app frame can shrink in Responses", () => {
  const old = "Evidence about yesterday's topic. ".repeat(130);
  const user = text => ({role:"user",content:[{type:"input_text",text}]});
  const current = standaloneText("Mute this computer");
  const prior = [user("Read the article."),
    {type:"function_call",name:"web_search",call_id:"q"},
    {type:"function_call_output",call_id:"q",output:[{type:"output_text",text:old}]},
    {role:"assistant",content:"Read."}];
  const request = {input:[...prior,user(current)]};
  const [projected] = project([request]);
  assert.match(projected.input[2].output[0].text,/Earlier research omitted/);
  assert.equal(projected.input[2].call_id,"q");
  const proxy = (name, args={}) => ({input:[prior[0],
    {...prior[1],name:"tool_call",arguments:JSON.stringify({name,arguments:args})},
    {...prior[2],name:"watch_run"},prior[3],user(current)]});
  const [watch] = project([proxy("watch_run")]);
  assert.match(watch.input[2].output[0].text,/Earlier research omitted/);
  const unresolved = [proxy("web_search"),proxy("terminal_execute_command"),proxy("watch_run",null)];
  assert.deepEqual(project(unresolved),unresolved);
  const protectedCases = [
    [...prior.slice(0,-1),user(current)],
    [...prior,user(current),user("Keep that reading.")],
    [...prior,user(current.replace("</turn_context>",""))],
    [...prior,user(current+"\n"+current)],
    [...prior,user(standaloneText("What is this?",{additional:current}))],
    [...prior,user("<!-- breadboard:omit-prior-reads:v1 -->")],
    [...prior,user(standaloneText("What was their claim?",{additional:"<!-- breadboard:omit-prior-reads:v1 -->"}))],
    ...[{call_id:"unknown"},{name:"web_extract"},{output:old.slice(0,200)},
      {output:[{type:"output_text",text:old},{type:"image",url:"keep"}]}]
      .map(change=>prior.map((msg,i)=>i===2?{...msg,...change}:msg).concat(user(current))),
  ].map(input=>({input}));
  assert.deepEqual(project(protectedCases),protectedCases);
});

test("real TypeScript context reaches Python middleware without losing source, authority or tools", () => {
  const history = canonical.map(({ role, content }) => ({ role, content }));
  const original = wire(history);
  const [deduplicated] = project([original]);
  assert.deepEqual(deduplicated.messages.slice(1), original.messages.slice(1));
  assert.deepEqual(deduplicated.tools, original.tools);
  assert.equal(deduplicated.reasoning_effort, original.reasoning_effort);
  assert.ok(!deduplicated.messages[0].content.includes(answer));
  assert.ok(deduplicated.messages[2].content.includes(answer));
  assert.match(deduplicated.messages[0].content, /Standing permissions/);
  assert.match(deduplicated.messages[0].content, /Artifact delivery rules/);
  assert.ok(JSON.stringify(deduplicated).length < JSON.stringify(wire(history, false)).length - 5_000);
});

test("a named live session keeps both the projected history and the cache headers", () => {
  const agent = path.join(root,"hermes-agent");
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"history-plugin-"));
  const request = wire(canonical.map(({role,content}) => ({role,content})));
  try {
    const source = `import json,sys
from types import SimpleNamespace
from unittest.mock import patch
import plugins.breadboard as breadboard
from hermes_cli.plugins import PluginManager
from hermes_cli.middleware import apply_llm_request_middleware
manager = PluginManager()
tools = []
ctx = SimpleNamespace(register_tool=lambda **kw: tools.append(kw["name"]),
                      register_hook=lambda *_: None,
                      register_middleware=lambda kind, cb: manager._middleware.setdefault(kind, []).append(cb))
breadboard.register(ctx)
with patch("hermes_cli.plugins.get_plugin_manager", return_value=manager):
    result = apply_llm_request_middleware(json.load(sys.stdin), session_id="study", turn_id="q1", api_call_count=1)
assert "garden_search" in tools
print(json.dumps({"payload":result.payload, "original":result.original_payload,"trace":result.trace}))`;
    const {payload,original} = JSON.parse(execFileSync(python, ["-X","utf8","-B","-c",source], {
      input:JSON.stringify(request), encoding:"utf8", windowsHide:true, cwd:agent, timeout:30000,
      env:{...process.env,HERMES_HOME:home, PYTHONNOUSERSITE:"1"},
    }));
    assert.deepEqual(original,request);
    assert.deepEqual(payload.tools,request.tools);
    assert.deepEqual(payload.messages.slice(1),request.messages.slice(1));
    assert.equal(payload.extra_headers["X-Session-Id"],"study");
    assert.equal(payload.extra_headers["X-Breadboard-Turn-Id"],"q1");
    assert.equal(payload.extra_headers["X-Breadboard-Call-Index"],"1");
    assert.ok(!payload.messages[0].content.includes(answer),"session tagging restored the entire repeated answer");
  } finally { fs.rmSync(home,{recursive:true,force:true}); }
});

test("search evidence keeps actual sources and text when the UI renders its own navigator", () => {
  const page = {gardenId:"maps", gardenName:"Maps", pageTitle:"Routes", pageSlug:"maps/paths",
    relPath:"maps/paths.md", heading:"Page 1", href:"/garden/maps?note=maps%2Fpaths", content:"Traverse the edge by bike. 🚲",
    locations:["Page 1"], evidenceAnchors:[]};
  const navigator = {kind:"garden-search",renderer:"garden-navigator",schemaVersion:1,
    data:{query:"by bike",gardens:[{slug:"maps",name:"Maps",results:[{pageSlug:"maps/paths",title:"Routes",excerpt:page.content}]}]}};
  const result = {gardens:[{gardenId:"maps",gardenName:"Maps"}],sources:["Routes (Maps)"],
    context:"Additional source lines. Claims and their provenance.",chunks:[page],uiResources:[navigator],warning:"Check the edition."};
  const text = JSON.stringify(result);
  const call = {role:"assistant",tool_calls:[{id:"s1",type:"function",function:{name:"garden_search",arguments:"{}"}}]};
  const reply = {role:"tool",tool_call_id:"s1",content:text};
  const messages = [call,reply,{role:"user",content:text}];
  const input = [{type:"function_call",name:"garden_search",call_id:"s1",arguments:"{}"},
    {type:"function_call_output",call_id:"s1",output:[{type:"input_text",text}]}];
  const [chat,responses]=project([{messages},{input}]);
  assert.deepEqual(chat.messages[0],call);
  assert.deepEqual(chat.messages[2],messages[2],"a quoted tool result remains user text");
  assert.equal(chat.messages[1].content,responses.input[1].output[0].text);
  const compact = JSON.parse(chat.messages[1].content);
  assert.ok(chat.messages[1].content.length < text.length * 0.75);
  const expected = structuredClone(result);
  delete expected.uiResources;
  delete expected.sources;
  for (const key of ["gardenName","pageSlug","evidenceAnchors"]) delete expected.chunks[0][key];
  assert.deepEqual(compact,expected);
  assert.deepEqual(project([chat])[0],chat);
  const strange = {role:"tool",name:"garden_search",tool_call_id:"s2",
    content:JSON.stringify({...result,uiResources:[{kind:"map"}],sources:["Unique"],chunks:[{...page,pageSlug:"other"}]})};
  const variant = JSON.parse(project([{messages:[strange]}])[0].messages[0].content);
  assert.deepEqual(variant.uiResources,[{kind:"map"}]);
  assert.deepEqual(variant.sources,["Unique"]);
  assert.equal(variant.chunks[0].pageSlug,"other");
  const keep = [{...reply,content:text.slice(0,-11)}, {...reply,name:"web_search"},
    {...reply,tool_call_id:"foreign"}, {...reply,content:JSON.stringify({...result,error:"denied"})},
    {...reply,content:[{type:"text",text},{type:"image_url",image_url:{url:"page.png"}}]}];
  assert.deepEqual(project([{messages:[call,...keep]}])[0].messages.slice(1),keep);
});

test("a missing page keeps every exact alternative, the Garden and the original diagnostic", () => {
  const entries = Array.from({length:12},(_,i)=>({folder:"lecture "+i,slug:"tides",relPath:"lecture "+i+"/tides.md"}));
  const make = matches => ({role:"tool",tool_call_id:"p",name:"garden_get_page",content:JSON.stringify({
    error:"No single page",gardenId:"sea",availableMatches:matches,
  })});
  const source = make(entries);
  const keep = [make([]),make([{...entries[0],slug:"alternative"}]),make([entries[1],{}]),
    {...source,name:"garden_search"}, {...source,role:"user"}];
  const messages = [source,...keep];
  const [clean,...others] = project([{messages}])[0].messages;
  assert.ok(clean.content.length < source.content.length);
  assert.deepEqual(JSON.parse(clean.content),{error:"No single page",gardenId:"sea",
    availableMatches:entries.map(({relPath})=>({relPath}))});
  assert.deepEqual(others,keep);
  assert.equal(JSON.parse(source.content).availableMatches.length,12);
});

test("a Garden excerpt can point to its own complete copy, never another hit or a cut-off passage", () => {
  const paragraph = "At dawn we counted five pairs of birds. 🪶 ".repeat(9);
  const hit = {gardenId:"atlas",gardenName:"Field guide",pageTitle:"Birds",heading:"Spring",
    relPath:"field/birds.md",href:"/garden/atlas?note=field%2Fbirds",content:paragraph};
  const header = (i,h=hit) => `## Retrieved evidence ${i}: ${h.pageTitle}\nGarden: ${h.gardenName}\nHeading: ${h.heading}\nPage path: ${h.relPath}\nSource: from-a-log\nClaims:\n- Nesting pairs may return.\n`;
  const block = (i,body,h) => header(i,h) + body;
  const make = (context,chunks=[hit]) => ({role:"tool",tool_call_id:"read",name:"garden_search",
    content:JSON.stringify({gardens:[],context,chunks})});
  const short = paragraph.slice(0,200);
  const context = [block(1,paragraph),block(2,paragraph+"A late sighting."),block(3,short)].join("\n\n---\n\n");
  const messages = [make(context,[hit,hit,hit]),make(block(1,paragraph.slice(1))),make(block(2,paragraph)),
    make(block(1,paragraph,{...hit,pageTitle:"Other"})),make(block(1,paragraph,{...hit,gardenName:"Other"})),
    make(block(1,paragraph,{...hit,relPath:"other.md"})),make(block(1,short)+"\n\n---\n\n"+block(2,paragraph)),
    make(paragraph),make(block(1,paragraph),[{...hit,contentRef:"Other pointer"}])];
  const [out] = project([{messages}]);
  const [search] = out.messages.map(m=>JSON.parse(m.content));
  assert.equal(search.context,context);
  for (const [i,row] of search.chunks.slice(0,2).entries()) {
    const expected = {...hit,contentRef:`Retrieved evidence ${i+1}`};
    delete expected.content;
    assert.deepEqual(row,expected);
  }
  assert.deepEqual(search.chunks[2],hit);
  assert.deepEqual(out.messages.slice(1),messages.slice(1));
  assert.deepEqual(project([out])[0],out);
});

test("figure inventories keep the Markdown, inspection paths and distinct source evidence", () => {
  const imagePath="/course/figures/speed (2).png";
  const caption="Measured speed versus calculated speed for two runs with the same load.";
  const row={imagePath,caption,markdown:`![${caption}](<${imagePath}>)`,availability:"available",
    sourceCaption:"Lab B",descriptionSource:"vision",visibleText:"𝑣₂",description:"A red curve.",context:"Second run."};
  const figures=[row, {...row,caption:"Edited [lab] title"}, {...row,availability:"omitted_unreliable"},
    {...row,imagePath:"/course/other/fig.png"}, {...row,markdown:null}];
  const result={gardenId:"course",relPath:"sources/book.md",figures,warning:"Preview",offset:0,nextOffset:5};
  const tool="garden_get_source_figure", content=JSON.stringify(result);
  const reply={role:"tool",tool_call_id:"f",name:tool,content};
  const messages=[reply,{...reply,content:JSON.stringify({...result,screenshot:{dataUrl:"image"}})},
    {...reply,content:[{type:"text",text:content},{type:"image_url",image_url:{url:"page.png"}}]},
    {...reply,content:JSON.stringify({...result,figures:[...figures,null]})},
    {...reply,content:JSON.stringify({...result,error:"denied"})}];
  const input=[{type:"function_call",name:tool,call_id:"f",arguments:"{}"},
    {type:"function_call_output",call_id:"f",output:content}];
  const [chat,responses]=project([{messages},{input}]);
  const projected=JSON.parse(chat.messages[0].content);
  assert.equal(projected.captionsInMarkdown,true);
  assert.equal(projected.figures[0].caption,undefined);
  assert.deepEqual(JSON.parse(responses.input[1].output),projected);
  delete projected.captionsInMarkdown;
  const item=projected.figures[0];
  item.caption=item.markdown.slice(2,-(`](<${item.imagePath}>)`.length));
  assert.deepEqual(projected,result);
  assert.deepEqual(chat.messages.slice(1),messages.slice(1));
  assert.deepEqual(project([chat])[0],chat);
});

test("Garden page projections preserve revision receipts, scopes, offsets, warnings and separate summaries", () => {
  const page={relPath:"one/coil.md",href:"/garden/lab?note=one%2Fcoil",excerpt:"A full turn.",content:"A full turn. Continue.",
    primaryConcepts:[],sourceAnchors:["P-1"],locations:[],revisionBodyReadId:"id1",truncated:true,nextOffset:21,
    understanding:null,understandingSource:"reader self-report, not tested mastery or a review grade"};
  const read=(name,obj)=>({role:"tool",name,tool_call_id:"read1",content:JSON.stringify(obj)});
  const separate={...page,excerpt:"Introductory line from a different page.",understanding:"low"};
  const original=[read("garden_get_page",page),read("garden_get_source_excerpt",separate)];
  const [first,second]=project([{messages:original}])[0].messages.map(m=>JSON.parse(m.content));
  const expected={...page};
  for(const key of ["excerpt","primaryConcepts","locations","understandingSource"]) delete expected[key];
  assert.deepEqual(first,expected);
  assert.equal(second.excerpt,separate.excerpt);
  assert.equal(second.understandingSource,separate.understandingSource);
  assert.deepEqual(second.sourceAnchors,["P-1"]);
});

test("restart, compression, edited answer and wrong branch retain the exact published answer", () => {
  const variants = [[], [{ role: "user", content: "Compacted summary: discussed a valve." }],
    [{ role: "assistant", content: answer.replaceAll("42", "24") }],
    [{ role: "assistant", content: "This is a different branch." }]];
  for (const result of project(variants.map(history => wire(history)))) {
    assert.ok(result.messages[0].content.includes(answer));
    assert.doesNotMatch(result.messages[0].content, /breadboard:recent-history|<!-- message /);
  }
});

test("framed context stays within the same budget and malformed truncation keeps all available bytes", () => {
  const large = Array.from({ length: 15 }, (_, n) => ({ role: "assistant", surface: "garden_chat", content: `${n} ` + "🙂".repeat(40_000) }));
  const context = composeRecentConversationContext(large, text => text, RECENT_CONTEXT_LIMIT, true);
  assert.ok(context.length <= RECENT_CONTEXT_LIMIT);
  assert.equal(context.isWellFormed(), true);
  const broken = { messages: [{ role: "system", content: context.slice(0, 500) }, { role: "user", content: "Continue." }] };
  assert.deepEqual(project([broken])[0], broken);
});

test("inline scope notes and unsynthesized worker results survive projection", () => {
  const messages = [
    ...canonical,
    { role: "user", surface: "garden_chat", content: "Why?", metadata: JSON.stringify({ inlineSelection: { requestId: "inline", highlightId: "selection" }, selectedText: "42 kPa" }) },
    { role: "assistant", surface: "garden_chat", content: "Worker findings remain needed. ".repeat(40), metadata: JSON.stringify({ delegatedAgentRun: true, externalAgentResult: "Original source findings." }) },
  ];
  const context = composeRecentConversationContext(messages, text => text, RECENT_CONTEXT_LIMIT, true);
  const request = wire(canonical.map(({ role, content }) => ({ role, content })));
  request.messages[0].content = context;
  const [result] = project([request]);
  assert.match(result.messages[0].content, /Ask here: a side question/);
  assert.match(result.messages[0].content, /42 kPa/);
  assert.match(result.messages[0].content, /Worker findings remain needed/);
});
