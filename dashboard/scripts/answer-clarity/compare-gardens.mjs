// Compare the 51 reference questions or a separate set on an indexed, read-only
// profile. No reindexing. Only the public fixture questions can go to the
// optional local embedder. Results contain counts and case numbers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { getEncoding } from 'js-tiktoken';
import { CASES } from '../retrieval-eval.mjs';
import { lookupTransfer } from './retrieval-transfer.mjs';
import '../learn-worker-import-hook.mjs';

function provider(url) {
  if (!url) return null;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(url)) throw Error('Use a loopback ChatMock /v1 URL');
  const model='local/bge-small-en-v1.5';
  return {model, async embed(input){
    const r=await fetch(url+'/embeddings',{method:'POST',redirect:'error',signal:AbortSignal.timeout(60000),
      headers:{'Content-Type':'application/json',Authorization:'Bearer local'},body:JSON.stringify({input,model})});
    if (!r.ok) throw Error('Local embeddings HTTP '+r.status);
    const {data}=await r.json();
    if (data?.length!==input.length || data.some(d=>d.embedding?.length!==384)) throw Error('Unexpected vectors');
    return data.map(d=>d.embedding);
  }};
}

export function summarizeLookup(rows) {
  if (!rows.length) return { count:0 };
  const mean = f => Math.round(rows.reduce((sum,r)=>sum+f(r),0)/rows.length*1000)/1000;
  return {count:rows.length, found:rows.filter(r=>r.rank).length, first:rows.filter(r=>r.rank===1).length,
    reciprocalRank:mean(r=>r.rank ? 1/r.rank : 0), tokens:mean(r=>r.tokens),
    meanMs:mean(r=>r.ms), medianMs:rows.map(r=>r.ms).sort((a,b)=>a-b)[Math.floor(rows.length/2)],
    usedVectors:rows.filter(r=>r.semantic).length};
}

// Measure just the vector stage. Use the same read snapshot for the two
// searches. This is safe even on old profiles without revision triggers.
// The model sees only the public queries. No passage, vector, ID or title
// leaves the process. Timings deliberately exclude embedding and startup.
async function compareVectors(db, gardens, embedder) {
  const {VectorHints}=await import('../../src/lib/semantic-vector-hints.ts');
  const {readVectorCandidates}=await import('../../src/lib/semantic-vectors.ts');
  if (!gardens.size || !embedder) throw Error('Provide --url and at least one authorized indexed Garden.');
  const ids=[...gardens.keys()];
  const cases=CASES.filter(([active])=>gardens.has(active));
  if (!cases.length) throw Error('No matching subjects in this Garden index.');
  const sample=Array.from({length:12},(_,i)=>cases[Math.floor(i*cases.length/12)]);
  const vectors=await embedder.embed(sample.map(c=>c[1]));
  const result=[];
  for (const [i,queryVector] of vectors.entries()) {
    const active=sample[i][0];
    const scope=i%4===2 ? [active] : (i%4===3 ? [...ids].reverse() : ids);
    const q={gardens:scope,model:embedder.model,queryVector};
    db.exec('BEGIN');
    try {
      // Re-create the hints for each trial, then run a second, different
      // question before releasing the snapshot. No dependency on schema
      // migrations, app activity, or a cache of answers to this question.
      const hints=new VectorHints(queryVector.length);
      const timed=async cache=>{
        const start=performance.now();
        const records=await readVectorCandidates(db,q,true,cache);
        return {ms:Math.round(performance.now()-start),ids:records.map(r=>r.id)};
      };
      let baseline;
      if (i%2===0) baseline=await timed();
      const start=performance.now();
      await readVectorCandidates(db,{...q,queryVector:vectors[(i+1)%vectors.length]},true,hints);
      const build=Math.round(performance.now()-start);
      const cached=await timed(hints);
      baseline??=await timed();
      if (JSON.stringify(baseline.ids)!==JSON.stringify(cached.ids))
        throw Error('Vector hit or rank mismatch on check '+i);
      result.push({i,gardens:scope.length,matched:baseline.ids.length,baseline:baseline.ms,build,cached:cached.ms});
    } finally { db.exec('ROLLBACK'); }
  }
  if (!result.some(r=>r.matched)) throw Error('No cached vectors matched this embedding model.');
  console.log(JSON.stringify({matched:result.reduce((s,r)=>s+r.matched,0),result}));
}

// Independent of the expected title. Damage one long, lowercase word in
// each eligible question. Never perturb a formula, number or initialism.
export function withTypo(question, index) {
  const match = [...question.matchAll(/(?<![\p{L}\p{N}_\\-])[a-z]{7,24}(?![\p{L}\p{N}_-])/gu)]
    .sort((a,b)=>b[0].length-a[0].length)[0];
  if (!match) return;
  const word = match[0], center = Math.floor(word.length / 2);
  let replacement;
  if (index % 3 === 0) {
    replacement = word.slice(0,center) + word.slice(center+1);
  } else if (index % 3 === 1) {
    let k=center;
    while (k>1 && word[k]===word[k+1]) k--;
    replacement = word.slice(0,k) + word[k+1] + word[k] + word.slice(k+2);
  } else {
    const row=["qwertyuiop","asdfghjkl","zxcvbnm"].find(r=>r.includes(word[center]));
    const i=row.indexOf(word[center]);
    replacement = word.slice(0,center) + (row[i+1]??row[i-1]) + word.slice(center+1);
  }
  if (word===replacement) return;
  return question.slice(0,match.index) + replacement + question.slice(match.index+word.length);
}

async function compare(db,root,user,url,{vectors,transfer,current,typos,corrections}) {
  const {retrieveAcrossGardens}=await import('../../src/lib/hermes/cross-garden-retrieval.ts');
  const {indexedFingerprint,queryTokens}=await import('../../src/lib/semantic-retrieval.ts');
  const {gardenFocus}=await import('../../src/lib/conversations/study-focus.ts');
  const embeddingProvider=provider(url);
  const enc=getEncoding('o200k_base');
  const gardens=new Map();
  for (const g of db.prepare("SELECT slug,name FROM clusters WHERE user_id=? AND memory_scope<>'garden_only'").all(user)) {
    const fingerprint=indexedFingerprint(db,g.slug);
    if (fingerprint && path.dirname(path.resolve(root,g.slug))===path.resolve(root))
      gardens.set(g.slug,{...g,rootPath:path.join(root,g.slug),fingerprint});
  }
  if (vectors) return compareVectors(db,gardens,embeddingProvider);
  const rows=[];
  const questions=corrections?[...CASES,...lookupTransfer]:transfer?lookupTransfer:CASES;
  for (const [id,[active,original,title,target]] of questions.entries()) {
    const question=corrections?"No, I mean "+original:typos?withTypo(original,id):original;
    if (!question) continue;
    if (!gardens.has(active) || !gardens.has(target)) continue;
    const primary=[gardens.get(active)];
    const others=[...gardens.values()].filter(g=>g.slug!==active).map(g=>({...g,resolve:async()=>g}));
    const f=gardenFocus({activeGardenSlug:active,request:question});
    if (corrections && (active!==target || !f.local || !f.courseOnly || queryTokens(f.query).length<4)) continue;
    const run = async revised => {
      const focused = corrections || revised;
      const start=performance.now();
      const result = focused && f.skip ? null : await retrieveAcrossGardens({
        database:db, primary, others:focused&&f.courseOnly ? [] : others, embeddingProvider,
        query:focused?f.query:question, preferSlide:focused&&f.preferSlide,
        primaryRanking: corrections && !revised ? "local" : focused ? f.primaryRanking : undefined,
        ...(focused&&!f.expand&&f.local ? {maxChunks:3,contextBudget:5000} : {}),
        concisePassages:focused&&!f.expand,
      });
      return {ms:Math.round(performance.now()-start),
        rank:(result?.chunks??[]).findIndex(c=>c.gardenSlug===target&&title.test(c.pageTitle))+1,
        tokens:enc.encode(result?.context??'').length,semantic:!!result?.semanticUsed};
    };
    // Alternate order to distribute cache effects.
    const [before,after]=current ? [undefined,await run(true)] :
      id%2 ? [await run(true),await run(false)].reverse() : [await run(false),await run(true)];
    rows.push({id,before,after,other:active!==target});
    if (rows.length%10===0) console.error('Checked',rows.length);
  }
  if (!rows.length) throw Error('No matching indexed test Gardens for that owner');
  const report=key=>({all:summarizeLookup(rows.map(r=>r[key])),cross:summarizeLookup(rows.filter(r=>r.other).map(r=>r[key]))});
  console.log(JSON.stringify({available:rows.length,skipped:questions.length-rows.length,
    ...(current ? {ranks:rows.map(r=>[r.id,r.after.rank])} : {
      before:report('before'),
      rankChanges:rows.filter(r=>r.before.rank!==r.after.rank).map(r=>[r.id,r.before.rank,r.after.rank]),
    }),after:report('after'),
    misses:rows.filter(r=>!r.after.rank).map(r=>r.id)},null,2));
}

if (import.meta.main) {
  const {values:f}=parseArgs({options:{...Object.fromEntries(['db','root','user','url'].map(k=>[k,{type:'string'}])),
    vectors:{type:'boolean'},transfer:{type:'boolean'},current:{type:'boolean'},typos:{type:'boolean'},corrections:{type:'boolean'}}});
  if (f.vectors && (f.transfer||f.current||f.typos||f.corrections)) throw Error('Run the exact-vector comparison separately.');
  if (f.corrections && (f.transfer||f.typos)) throw Error('Corrections use both sets of unmodified questions.');
  if (!f.db||!f.root||!Number.isSafeInteger(Number(f.user))||Number(f.user)<1)
    throw Error('Supply --db, --root (Garden content directory) and --user (numeric owner ID)');
  const tmp=path.resolve(tmpdir());
  const temp=mkdtempSync(path.join(tmp,'compare-gardens-'));
  process.env.BREADBOARD_DATA_DIR=temp;
  let db;
  try {
    db=new Database(f.db,{readonly:true,fileMustExist:true});
    db.pragma('query_only=ON');
    await compare(db,f.root,Number(f.user),f.url,f);
  } finally {
    if (db) {
      db.close();
      const {default:isolated}=await import('../../src/lib/db.ts');
      isolated.close();
    }
    if (path.dirname(path.resolve(temp))===tmp && path.basename(temp).startsWith('compare-gardens-'))
      rmSync(temp,{recursive:true,force:true});
  }
  process.exit(0);
}
