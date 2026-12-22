// Compare complete results on synthetic data without opening a user library.
// Includes native process startup, pipe transfer, exact re-ranking and the
// optional dashboard worker round trip. Run from dashboard with Node 24.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { dashboardReadWorker } from "../../src/lib/dashboard-read-worker.ts";
import { ensureVectorRevision, snapshotHints, VectorHints } from "../../src/lib/semantic-vector-hints.ts";
import { tryNativeHints } from "../../src/lib/semantic-native-hints.ts";
import { readVectorCandidates } from "../../src/lib/semantic-vectors.ts";

const {values: f} = parseArgs({options:{
  rows:{type:"string",default:"64000"}, trials:{type:"string",default:"3"},
  indexed:{type:"boolean"}, worker:{type:"boolean"},
}});
const count = Number(f.rows), trials = Number(f.trials);
assert.ok(Number.isInteger(count) && count >= 30000 && count <= 150000, "rows must be 30000..150000");
assert.ok(Number.isInteger(trials) && trials > 0 && trials <= 20, "trials must be 1..20");
const binary = process.env.BREADBOARD_TEST_VECTOR_READER;
assert.ok(binary && path.isAbsolute(binary) && statSync(binary).isFile(), "Set BREADBOARD_TEST_VECTOR_READER to the release executable");
const root = mkdtempSync(path.join(os.tmpdir(),"garden vector bench "));
const file = path.join(root,"database","brain.db");
const gardens = Array.from({length:19},(_,i)=>"garden-"+i);
const d = 384, model = "example/v1";
function vector(seed) {
  let n = seed ^ 0x9e3779b9;
  return Float32Array.from({length:d},()=>{
    n ^= n << 13;
    n ^= n >>> 17;
    n ^= n << 5;
    return n / 2147483648;
  });
}
function key(i) { return createHash("sha256").update(String(i)).digest("hex"); }
function seed() {
  mkdirSync(path.dirname(file));
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE semantic_chunks (
      id TEXT PRIMARY KEY, garden_slug TEXT NOT NULL, page_rel_path TEXT NOT NULL,
      content_hash TEXT NOT NULL, content TEXT NOT NULL
    );
    CREATE INDEX idx_semantic_chunks_garden_page ON semantic_chunks(garden_slug,page_rel_path);
    CREATE INDEX idx_semantic_chunks_content_hash ON semantic_chunks(content_hash);
    CREATE TABLE semantic_embedding_cache (
      content_hash TEXT NOT NULL, model TEXT NOT NULL, vector_json TEXT NOT NULL,
      dimensions INTEGER NOT NULL, created_at TEXT NOT NULL, vector_blob BLOB, PRIMARY KEY(content_hash,model)
    );`);
    if (f.indexed) db.exec("CREATE INDEX idx_semantic_chunks_garden_id ON semantic_chunks(garden_slug,id)");
    ensureVectorRevision(db);
    const chunk = db.prepare("INSERT INTO semantic_chunks VALUES(?,?,?,?,?)");
    const put = db.prepare("INSERT INTO semantic_embedding_cache VALUES(?,?,'',?,'',?)");
    const filler = "A synthetic passage with enough text to occupy disk space. ".repeat(30);
    db.transaction(()=>{
      for (let i=0; i<count; i++) {
        const shared = i % 17 === 16;
        const hash = key(shared ? i-1 : i);
        const slug = i < count/2 ? gardens[0] : gardens[1+i%18];
        chunk.run(key("id:"+i),slug,"pages/"+Math.floor(i/6)+".md",hash,String(i)+" "+filler);
        if (!shared) put.run(hash,model,d,Buffer.from(vector(i).buffer));
      }
      chunk.run("excluded","private","private.md",key(0),"Private passage");
    })();
  } finally { db.close(); }
}

function median(values) {
  const v = [...values].sort((a,b)=>a-b);
  return Math.round((v[Math.floor(v.length/2)]+v[Math.floor((v.length-1)/2)])/2);
}
const samples = {};
async function time(name,task) {
  const start = performance.now();
  const result = await task();
  (samples[name] ??= []).push(Math.round(performance.now()-start));
  return result;
}
const makeQuery = i=>({model,queryVector:Array.from(vector(10000000+i)),gardens:i%2 ? [...gardens].reverse() : gardens});
let comparisons = 0;
function verify(rows,reference) {
  assert.equal(reference.length,60);
  assert.deepEqual(rows, reference);
  comparisons += rows.length;
}

async function compare(db) {
  db.exec("BEGIN");
  const {snapshot} = snapshotHints(db,model,d);
  for (let i=0; i<trials; i++) {
    // Each run starts with an empty index. Rotate the first implementation
    // and change the query and scope order even on the warm measurements.
    const q = makeQuery(i*2), other = makeQuery(i*2+1);
    const js = new VectorHints(d,snapshot), rust = new VectorHints(d,snapshot);
    const results = {};
    const methods = {
      exact:()=>readVectorCandidates(db,q,true),
      jsCold:()=>readVectorCandidates(db,q,true,js),
      nativeCold:async()=>{
        assert.ok(await tryNativeHints(db,q,rust),"Rust path unavailable, refusing to time a fallback");
        return readVectorCandidates(db,q,true,rust);
      },
    };
    const order = Object.keys(methods);
    order.push(...order.splice(0,i%3));
    for (const name of order) results[name] = await time(name,methods[name]);
    verify(results.nativeCold,results.exact);
    verify(results.jsCold,results.exact);
    const candidates = rust.candidates(q.gardens,q.queryVector);
    assert.ok(candidates?.length >= 60 && candidates.every(r=>typeof r.id==="number"));
    const baseline = await time("exact",()=>readVectorCandidates(db,other,true));
    const a = await time("nativeWarm",()=>readVectorCandidates(db,other,true,rust));
    const b = await time("jsWarm",()=>readVectorCandidates(db,other,true,js));
    verify(a,baseline);
    verify(b,baseline);
  }
  db.exec("COMMIT");
}
async function workerCheck(db) {
  const run = dashboardReadWorker("src/lib/semantic-lexical-worker.ts","Garden benchmark",45000,2000);
  for (const [i,g] of [gardens,[gardens[0]],gardens.slice(1).reverse(),gardens].entries()) {
    const query = {...makeQuery(i+501),gardens:g};
    const expected = await readVectorCandidates(db,query,true);
    const result = await time(i===0 ? "workerCold" : "workerWarm",()=>run({file,vector:query}));
    verify(result.rows,expected);
  }
}

try {
  process.env.BREADBOARD_DATA_DIR = path.toNamespacedPath(root);
  process.env.BREADBOARD_GARDEN_VECTOR_READER = path.toNamespacedPath(binary);
  process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = path.toNamespacedPath(process.cwd());
  seed();
  const db = new Database(file,{readonly:true,fileMustExist:true});
  try {
    await compare(db);
    if (f.worker) await workerCheck(db);
  } finally { db.close(); }
  console.log(JSON.stringify({count,trials,dimension:d,indexed:!!f.indexed,comparisons,
    medianMs:Object.fromEntries(Object.entries(samples).map(([name,v])=>[name,median(v)])),
    samplesMs:samples}));
} finally { rmSync(root,{recursive:true,force:true,maxRetries:5}); }
