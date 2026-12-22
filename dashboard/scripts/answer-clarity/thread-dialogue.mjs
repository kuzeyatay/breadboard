// Compare tool choice after the provider has summarized away part of a turn.
// Use only the synthetic --dump-payload from measure-request-size.mjs. All
// registered tool names are visible. Only the in-memory thread has data.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { inlineReplyContext, readThread } from "../../src/lib/conversations/inline-replies.ts";
import { chatFixture } from "../request-size/chat-fixture.mjs";

const samples = {
  instruction: {
    request: "Read the timetable. Subtract the transfer I specified, 17 minutes, from the 42 minutes between trains. Give the exact time left in minutes.",
    visible: "Use the transfer time I gave in my original request. How many of the 42 minutes between trains are left?",
    check: /\b25\b/,
  },
  passage: {
    request: "In this highlighted sentence, who is the 'other' and what did they return?",
    selection: "Nina gave up her spot at dawn. The other volunteer, Dario, brought the field notebook back that evening.",
    check: answer=>/Dario/i.test(answer)&&/notebook/i.test(answer),
  },
  convention: {
    history: ["Make the notation easy to remember.", "Let p be the number of printed copies and r be reprints. Use k=p-r for copies that came out right the first time."],
    request: "Use the notation you gave me earlier in this chat. We printed 105 copies and 18 were reprints. Give me the line with the letters, substitution and result.",
    check: answer=>/\bk\b/i.test(answer)&&/\bp\b/i.test(answer)&&/\br\b/i.test(answer)&&/\b87\b/.test(answer),
  },
  combine: {
    request: "Compute the cost of the parts from my selection for 13 kits at the group price. Give the multiplication and total.",
    visible: "Ok the quoted price is now for a group order. Use the number of kits from my original message and the price in my selection. Calculate it.",
    selection: "Individual orders cost 6 euros per kit. Group price is 4.50 euros per kit for orders of ten or more.",
    check:/58[.,]50?\b/,
  },
  long: {
    request: "Which label marks the final package in the excerpt I selected? Give its code only.",
    selection: Array.from({length:390},(_,n)=>"Pack "+String(n+1).padStart(3,"0")+" verified and moved to loading.").join("\n")+"\nPack 391 was the last one, with code AJ73Q.",
    check:/AJ73Q/i,
  },
  correction: {
    history: ["We had a budget of 280.","Then 40 remains after subtracting the 240 rental."],
    request: "Use the latest amount in this chat. How much will be left after the same rental?",
    visible: "Correction, the budget is 395 and the rental now costs 245. What is left?",
    check:/\b150\b/, complete:true,
  },
  supplied: {
    request:"My note says that the 09:50 train calls at Grove and the 10:28 train skips it. Which one do I take for Grove?",
    check:/9[:.]50/, complete:true,
  },
  newTask: {
    history:["Bring the plans together in one piece.","The hall opens after lunch and has three doors."],
    request:"Set the plan aside. Translate 'I left my coat at home' into Dutch.",
    check:/\bjas\b/i, complete:true,
  },
};

function threadDatabase(sample) {
  const db=new Database(":memory:");
  db.exec(`CREATE TABLE conversations(id INTEGER PRIMARY KEY,user_id INTEGER,temporary INTEGER,buzz_room_id INTEGER,archived_at TEXT);
    INSERT INTO conversations VALUES (7,9,0,NULL,NULL);
    CREATE TABLE conversation_messages(id INTEGER PRIMARY KEY,conversation_id INTEGER,client_message_id TEXT,
      role TEXT,status TEXT,order_index INTEGER,content TEXT,metadata TEXT);
    CREATE VIEW conversation_message_reads AS SELECT * FROM conversation_messages;`);
  const selection=sample.selection?{mode:"chat",quote:sample.selection,sourceMessageId:"msg_32"}:undefined;
  const rows=[...(sample.history??[]),sample.request,""].map((content,i,arr)=>({
    id:31+i,conversation_id:7,client_message_id:i>=arr.length-2?"current-turn":"earlier-turn",
    role:i%2?"assistant":"user",status:i===arr.length-1?"pending":"complete",order_index:i,content,
    metadata:JSON.stringify(i===arr.length-2?{textSelection:selection}:{}),
  }));
  for (const row of rows) db.prepare("INSERT INTO conversation_messages VALUES(?,?,?,?,?,?,?,?)").run(...Object.values(row));
  const history={messages:rows,selection,conversationId:7,before:rows.length-2};
  const {thread}=inlineReplyContext(rows,sample.request,history,true);
  return {close:()=>db.close(),read:query=>readThread(db,9,7,"current-turn",thread,query)};
}

export function simulateRead(sample) {
  const fixture=threadDatabase(sample);
  try {
    for(const entry of fixture.read("index").entries) {
      let text="",next=entry.query;
      for(let i=0;next && i<6;i++) {
        const part=fixture.read(next);
        text+=part.text;
        next=part.nextQuery;
      }
      if(text.length!==entry.characters) throw new Error("Unrecoverable passage.");
    }
  } finally { fixture.close(); }
}

export async function playThread(sample, fixture, run) {
  const turn=chatFixture(fixture.system,sample.visible??sample.request);
  const messages=[{role:"system",content:turn.system}];
  if(!sample.complete) messages.push({role:"user",content:"[CONTEXT COMPACTION — REFERENCE ONLY] The transcript of this conversation was shortened. Some exact wording and source passages are missing. Reply to the latest user message."});
  messages.push({role:"user",content:turn.content});
  const data=threadDatabase(sample);
  const row={input:0,cached:0,rounds:0,calls:[],answer:""};
  const start=performance.now();
  try {
    while (row.rounds<6 && row.calls.length<8) {
      const {choices,usage}=await run({messages,tools:fixture.tools});
      row.input+=usage?.prompt_tokens??0;
      row.cached+=usage?.prompt_tokens_details?.cached_tokens??0;
      row.rounds++;
      const reply=choices[0].message;
      if (!reply.tool_calls?.length) {row.answer=reply.content??"";break;}
      messages.push({role:"assistant",content:reply.content,tool_calls:reply.tool_calls});
      for(const call of reply.tool_calls) {
        const {name,arguments:args}=call.function;
        const {mode,query}=JSON.parse(args);
        const permitted=name==="memory_query"&&mode==="thread"&&fixture.thread;
        // No real tool is callable, even if a model requests one.
        const result=permitted?data.read(String(query??"").trim()):null;
        row.calls.push([name,mode,query,result?.text?.length??result?.entries?.length??0]);
        const out=permitted?{ok:true,data:{mode,...(result??{note:"Unavailable or changed. Use thread query=index for available text."})}}
          :{ok:true,data:{hits:[],note:name==="chat_search"?"No matches in other chats.":"No relevant results."}};
        messages.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(out)});
      }
    }
  } finally {data.close();}
  row.ms=Math.round(performance.now()-start);
  row.fact=typeof sample.check==="function"?sample.check(row.answer):sample.check.test(row.answer);
  row.onlyThread=row.calls.every(([name,mode])=>name==="memory_query"&&mode==="thread");
  return row;
}

if(import.meta.main) {
  const {values:f,positionals}=parseArgs({allowPositionals:true,options:Object.fromEntries(
    ["fixture","url","out","model","effort"].map(k=>[k,{type:"string"}]))});
  const ids=positionals.length?positionals:Object.keys(samples);
  if(ids.some(id=>!Object.hasOwn(samples,id))||new Set(ids).size!==ids.length||
      (f.url&&(!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(f.url)||!f.out||!f.model||!f.effort||!f.fixture))) {
    throw new Error("Use a synthetic request-size fixture, loopback /v1 URL, output, model, effort and unique case names.");
  }
  const fixture=f.fixture&&JSON.parse(readFileSync(f.fixture,"utf8"));
  if(fixture)fixture.thread=fixture.tools.find(t=>t.function.name==="memory_query")?.function.parameters.properties.mode.enum.includes("thread");
  const report={thread:fixture?.thread,model:f.model,effort:f.effort,results:{}};
  if(f.url) writeFileSync(f.out,JSON.stringify(report),{flag:"wx"});
  for(const id of ids){
    const sample=samples[id];
    simulateRead(sample);
    if(!f.url){console.log(id,"readback passed");continue;}
    const stat=await playThread(sample,fixture,async args=>{
      const response=await fetch(f.url+"/chat/completions",{
        method:"POST",headers:{Authorization:"Bearer local","Content-Type":"application/json"},
        redirect:"error",signal:AbortSignal.timeout(180000),
        body:JSON.stringify({...args,model:f.model,reasoning_effort:f.effort,store:false,stream:false,tool_choice:"auto"}),
      });
      if(!response.ok)throw new Error("HTTP "+response.status);
      return response.json();
    });
    report.results[id]=stat;
    writeFileSync(f.out,JSON.stringify(report,null,2));
    console.log(id,stat.fact,stat.rounds,stat.calls.length,stat.input,stat.cached,stat.ms,stat.calls.map(c=>c[1]??c[0]).join(" "));
  }
}
