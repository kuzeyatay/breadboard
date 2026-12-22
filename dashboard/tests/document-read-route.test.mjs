import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { issueCapabilityToken } from "../src/lib/hermes/capability-token.ts";

// Exercise the real capability and paging code, without starting a dashboard
// or writing generated document skills into a user's account.
test("the document tool can resume long Markdown safely without rescanning every file", async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const state = globalThis.__documentReadTest = {
    session:{id:5,user_id:9,garden_id:12}, token:null, lists:0, events:[],
    index:"a".repeat(23_999) + "📖" + " another heading ".repeat(1_660) + "\nlast page",
  };
  t.after(() => { delete globalThis.__documentReadTest; });
  const stubs = {
    "next/server": "export const NextResponse=Response;",
    "@/lib/hermes/tool-service-auth.ts": "export const capabilityForInternalToolRequest=()=>globalThis.__documentReadTest.token;",
    "@/lib/hermes/route-helpers.ts": `export class ApiError extends Error {
        constructor(status,code,message){super(message);this.status=status;this.code=code;}
      }
      export const apiErrorResponse=e=>Response.json({error:e.code},{status:e.status??500});
      export const requireEnabled=()=>{};
      export const readJsonBody=req=>req.json();`,
    "@/lib/hermes/runtime-store.ts": `export const getRuntimeSessionById=id=>id===5&&globalThis.__documentReadTest.session;
      export const runtimeExternalSessionId=()=>"test-session";
      export const recordAuditEvent=e=>globalThis.__documentReadTest.events.push(e);`,
    "@/lib/document-skills/store.ts": `const s=globalThis.__documentReadTest;
      export const findSkillBySlug=(user,slug)=>user===9&&slug==="course"&&{title:"Course",status:"ready"};
      export const listSkillFiles=()=>{s.lists++;return [{path:"SKILL.md"}]};
      export const readSkillFile=(slug,file)=>file==="SKILL.md"?s.index:null;`,
  };
  const result = await build({
    entryPoints:["src/app/api/hermes/tools/document-skill/route.ts"],absWorkingDir:root,
    bundle:true,write:false,platform:"node",format:"cjs",packages:"external",
    plugins:[{name:"document-fixture",setup(builder) {
      builder.onResolve({filter:/.*/}, args => Object.hasOwn(stubs,args.path) ? {path:args.path,namespace:"test"} : undefined);
      builder.onLoad({filter:/.*/,namespace:"test"},args=>({contents:stubs[args.path],loader:"js"}));
    }}],
  });
  const route={exports:{}};
  new Function("require","module","exports",result.outputFiles[0].text)(createRequire(import.meta.url),route,route.exports);
  const call = (args={})=>route.exports.POST(new Request("http://localhost/api/hermes/tools/document-skill",{
    method:"POST",body:JSON.stringify({args:{slug:"course",file:"SKILL.md",...args}}),
  }));
  const token=(userId,tool="document_skill_read")=>issueCapabilityToken({
    userId,conversationId:3,surface:"dashboard_terminal",breadboardSessionId:"5",hermesSessionId:"test-session",allowedTools:[tool],
  });
  assert.equal((await call()).status,403);
  state.token=token(9,"garden_search");
  assert.equal((await call()).status,403);
  state.token=token(8);
  assert.equal((await call()).status,403);
  state.token=token(9);
  for (const offset of [-1,24_000,1.5,"100",true,state.index.length+1]) {
    assert.equal((await call({offset})).status,400);
  }
  assert.equal((await (await call({slug:"unlisted"})).json()).ok,false);
  assert.equal(state.events.length,0);
  let offset=0, text="";
  for(let i=0;i<4 && offset!==null;i++){
    const {ok,data}=await (await call({offset})).json();
    assert.ok(ok);
    assert.equal(data.offset,offset);
    assert.equal(data.truncated,data.nextOffset!==null);
    assert.ok(data.content.length<=24_000);
    assert.ok(data.content.isWellFormed());
    text+=data.content;
    offset=data.nextOffset;
  }
  assert.equal(offset,null);
  assert.equal(text,state.index);
  assert.deepEqual(state.events.map(e=>e.payload.offset),[0,23_999,47_999]);
  assert.equal(state.lists,0);
  for(const file of ["","missing.md"]){
    const {data}=await (await call({file})).json();
    assert.deepEqual(data.files,["SKILL.md"]);
  }
  assert.equal(state.lists,2);
});
