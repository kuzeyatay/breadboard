import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import Database from 'better-sqlite3';

async function fixture(t) {
  const state = { reads: [], generations: [], generates: 0, personalize: true, recall: true, allowedGarden: true };
  globalThis.recommendationCacheFixture = state;
  delete globalThis.breadboardRecommendationsV1;
  t.after(() => { delete globalThis.recommendationCacheFixture; delete globalThis.breadboardRecommendationsV1; });
  const mocks = {
    '../personal-context/suggestions.ts': 'export const learnedEvidence=async()=>globalThis.recommendationCacheFixture.learned ?? [];',
    '../system-prompts/service.ts': 'export const systemPromptRevision=()=>0;',
    'server-only': '',
    // The shown-cards board goes to a real in-memory database when a test
    // supplies one; every other query keeps answering the garden check.
    '../db.ts': `const f=()=>globalThis.recommendationCacheFixture;
      export default {
        exec:sql=>{ if(!f().shownDb) throw Error('no store'); return f().shownDb.exec(sql); },
        prepare:sql=>f().shownDb&&/recommendation_shown_cards/.test(sql)?f().shownDb.prepare(sql):
          ({get:()=>/SELECT sources FROM initiative_settings/.test(sql)?{sources:JSON.stringify(f().sources??{})}:f().allowedGarden}),
      };`,
    '../hermes/route-core.ts': 'export class ApiError extends Error {constructor(status,code,message){super(message);this.status=status;}}',
    '../hermes/runtime-store.ts': 'export const getHermesUserSettings=()=>({composerSwitches:{personalize:globalThis.recommendationCacheFixture.personalize},defaultModel:"test",fallbackModel:"test"});',
    '../recall/settings.ts': 'export const getRecallSettings=()=>({agentAccess:globalThis.recommendationCacheFixture.recall});',
    './sources.ts': `export const readRecommendationEvidence=async(user,context,options)=>{
      const s=globalThis.recommendationCacheFixture;s.reads.push({user,context,options});
      if(s.holdRead)await s.holdRead;
      return s.evidence ?? [{id:'chat:'+user,source:'chat',title:'Work '+user,summary:'',gardenSlug:context.gardenSlug}];
    };`,
    './generate.ts': `export const generateRecommendations=async({evidence,shown})=>{
      const s=globalThis.recommendationCacheFixture;s.generates++;s.generations.push({previousPrompts:(shown??[]).map(card=>card.prompt)});
      if(s.holdGeneration)await s.holdGeneration;
      return [{id:evidence[0].id,prompt:evidence[0].title,sourceIds:[evidence[0].id],sourceLabel:'Recent chat'}];
    };`,
  };
  const built=await build({entryPoints:[path.resolve(import.meta.dirname,'../src/lib/recommendations/service.ts')],bundle:true,write:false,format:'cjs',platform:'node',
    plugins:[{name:'boundaries',setup(b){
      b.onResolve({filter:/.*/},args=>Object.hasOwn(mocks,args.path)?{path:args.path,namespace:'fixture'}:undefined);
      b.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:mocks[args.path],loader:'js'}));
    }}]});
  const bundled={exports:{}};
  new Function('module','exports','require',built.outputFiles[0].text)(bundled,bundled.exports,createRequire(import.meta.url));
  return {state, ...bundled.exports};
}

test('recommendations share reads across surfaces but never across accounts or gardens', async t=>{
  const f=await fixture(t);
  const same=await Promise.all([f.recommendationsForUser(1,{}),f.recommendationsForUser(1,{})]);
  assert.deepEqual(same[0],same[1]);assert.equal(f.state.reads.length,1);assert.equal(f.state.generates,1);
  const other=await f.recommendationsForUser(2,{});assert.equal(other[0].prompt,'Work 2');
  await f.recommendationsForUser(1,{gardenSlug:'circuits'});assert.equal(f.state.reads.length,3);
  f.state.allowedGarden=false;
  await assert.rejects(f.recommendationsForUser(1,{gardenSlug:'private'}),{status:403});
  f.state.personalize=false;assert.deepEqual(await f.recommendationsForUser(1,{}),[]);
  assert.equal(f.state.reads.length,3);
});

test('only the personal board requests deeper checks and source changes cancel in-flight reads',async t=>{
  const f=await fixture(t);let release;
  f.state.sources={drive:true,mailFiles:true,connectedTasks:true,appIdeas:false,unknown:true};
  await f.recommendationEvidence(1,{});
  assert.equal(f.state.reads.at(-1).options.connectedCards,false);
  f.state.holdRead=new Promise(resolve=>{release=resolve;});
  const pending=f.recommendationsForUser(1,{});
  const {options}=f.state.reads.at(-1);
  assert.equal(options.connectedCards,true);
  assert.deepEqual(options.sources,{drive:true,mailFiles:true,connectedTasks:true,appIdeas:false});
  f.state.sources={projects:false,mail:false,tasks:false,chats:false};
  release();
  assert.deepEqual(await pending,[]);
  assert.equal(f.state.generates,0);
  await f.recommendationsForUser(1,{});
  assert.deepEqual(f.state.reads.at(-1).options.sources,f.state.sources);
  assert.equal(f.state.generates,1);
  for (const context of [{pageTitle:"Study guide"},{gardenSlug:"physics"},{surface:"web-search"}]) {
    await f.recommendationsForUser(1,context);
    assert.equal(f.state.reads.at(-1).options.connectedCards,false);
  }
});

test('three-minute refresh rereads evidence and hands back the cards on screen, separately for each user',async t=>{
  const f=await fixture(t);
  const now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await f.recommendationsForUser(1,{});
  await f.recommendationsForUser(1,{});
  assert.equal(f.state.generates,1);
  t.mock.method(Date,'now',()=>now+180_001);
  await f.recommendationsForUser(1,{});
  assert.equal(f.state.reads.length,2);
  assert.deepEqual(f.state.generations.at(-1).previousPrompts,['Work 1']);
  await f.recommendationsForUser(2,{});
  assert.deepEqual(f.state.generations.at(-1).previousPrompts,[]);
});

test('cached evidence used by cards and inline suggestions cannot escape garden scope',async t=>{
  const f=await fixture(t);
  f.state.evidence=[{id:'garden:1',source:'garden',title:'Circuits',summary:'Notes',gardenSlug:'circuits'},
    {id:'calendar:1',source:'calendar',title:'Gym',summary:'Routine workout'},
    {id:'garden:2',source:'garden',title:'Neuro',summary:'Other notes',gardenSlug:'neuro'}];
  for(let index=0;index<2;index++) {
    const evidence=await f.recommendationEvidence(1,{gardenSlug:'circuits'});
    assert.deepEqual(evidence.map(item=>item.id),['garden:1']);
  }
  assert.equal(f.state.reads.length,1);
  const cards=await f.recommendationsForUser(1,{gardenSlug:'empty'});
  assert.deepEqual(cards,[],'no grounded evidence means no cards, not generic garden filler');
  assert.equal(f.state.generates,0);
});

test('Recall revocation while generating suppresses the result and changes the cached evidence policy', async t=>{
  const f=await fixture(t);let release;
  f.state.holdGeneration=new Promise(resolve=>{release=resolve;});
  const result=f.recommendationsForUser(1,{});
  while(!f.state.generates) await new Promise(resolve=>setImmediate(resolve));
  f.state.recall=false;release();assert.deepEqual(await result,[]);
  await f.recommendationsForUser(1,{});assert.equal(f.state.reads.length,2);
});

test('explicit refresh keeps the cards on screen; privacy invalidation forgets them',async t=>{
  const f=await fixture(t);
  await f.recommendationsForUser(1,{});
  await f.recommendationsForUser(1,{}, {refresh:true});
  assert.deepEqual(f.state.generations.at(-1).previousPrompts,['Work 1']);
  f.invalidateRecommendations(1);
  await f.recommendationsForUser(1,{});
  assert.deepEqual(f.state.generations.at(-1).previousPrompts,[]);
});

test('disconnect invalidates in-flight source reads and generated cards', async t=>{
  const f=await fixture(t);let release;
  f.state.holdRead=new Promise(resolve=>{release=resolve;});
  const read=f.recommendationEvidence(1,{});
  f.invalidateRecommendations(1);release();assert.deepEqual(await read,[]);
  f.state.holdRead=null;
  f.state.holdGeneration=new Promise(resolve=>{release=resolve;});
  const result=f.recommendationsForUser(1,{});
  while(!f.state.generates) await new Promise(resolve=>setImmediate(resolve));
  f.invalidateRecommendations(1);release();assert.deepEqual(await result,[]);
  f.state.holdGeneration=null;
  assert.equal((await f.recommendationsForUser(1,{})).length,1);
  assert.equal(f.state.reads.length,3);
});

test('the cards on screen survive a server restart, and a privacy reset forgets them there too',async t=>{
  const shownDb=new Database(':memory:');
  const before=await fixture(t);before.state.shownDb=shownDb;
  await before.recommendationsForUser(1,{});
  // A fresh bundle with no shared in-memory state is a restarted server.
  const after=await fixture(t);after.state.shownDb=shownDb;
  await after.recommendationsForUser(1,{});
  assert.deepEqual(after.state.generations.at(-1).previousPrompts,['Work 1']);
  after.invalidateRecommendations(1);
  assert.equal(shownDb.prepare('SELECT COUNT(*) AS n FROM recommendation_shown_cards').get().n,0);
});
