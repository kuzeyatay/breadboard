import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Database from "better-sqlite3";
import { VectorHints, ensureVectorRevision, snapshotHints } from "../src/lib/semantic-vector-hints.ts";
import { readVectorCandidates } from "../src/lib/semantic-vectors.ts";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"vector-hints-"));
  const file = path.join(dir,"test.db");
  const db = new Database(file);
  db.pragma("journal_mode=WAL");
  db.exec(`CREATE TABLE semantic_chunks (id TEXT PRIMARY KEY, garden_slug TEXT, content_hash TEXT, content TEXT);
    CREATE TABLE semantic_embedding_cache (model TEXT, content_hash TEXT, vector_json TEXT, vector_blob BLOB, PRIMARY KEY(content_hash,model));`);
  const chunk = db.prepare("INSERT INTO semantic_chunks VALUES(?,?,?,?)");
  const vector = db.prepare("INSERT OR REPLACE INTO semantic_embedding_cache VALUES(?,?,?,?)");
  const insert = (id,garden,v,asJson=false,model="model") => {
    chunk.run(id,garden,id,"Evidence "+id);
    vector.run(model,id,asJson?JSON.stringify(v):"[]",asJson?null:Buffer.from(Float32Array.from(v).buffer));
  };
  const read = new Database(file,{readonly:true});
  t.after(()=>{read.close();db.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {db,read,insert,vector};
}

async function lookup(read, query) {
  read.exec("BEGIN");
  try {
    const hints = snapshotHints(read,query.model,query.queryVector.length);
    return { hints,rows:await readVectorCandidates(read,query,true,hints) };
  } finally { read.exec("COMMIT"); }
}

test("the fast candidate set is conservative for close scores, ties, different scopes, legacy rows and model changes", async t => {
  const {db,read,insert}=fixture(t);
  const size=63;
  const direction = (i) => Array.from({length:size},(_,j)=>Math.sin((j+3)*(i+.01))+.2*Math.cos(j+i));
  const probe = direction(0);
  const q = {gardens:["one","two"],model:"model",queryVector:probe};
  db.transaction(()=>{
    for(let i=0;i<2000;i++){
      const value = i<97 ? probe.map((v,j)=>v+(i%3)*1e-5*(j%4)) : direction(i);
      insert("row-"+(2000-i),i%2?"one":"two",value,i%5===0);
    }
    insert("private","excluded",probe);
    insert("model2","one",probe,true,"second");
    insert("zero","one",probe.map(()=>0));
    insert("short","one",[1,0]);
  })();
  ensureVectorRevision(read);
  const old=await lookup(read,q);
  assert.equal(old.hints,undefined);
  ensureVectorRevision(db);
  ensureVectorRevision(db);
  const cold=await lookup(read,q);
  assert.deepEqual(cold.rows,old.rows);
  const ids = cold.hints.candidates(q.gardens,q.queryVector);
  assert.ok(ids.length>=60 && ids.length<500,ids.length);
  assert.equal(ids.some(c=>c.id==="private"),false);
  for(let i=0;i<12;i++){
    const queryVector = i<2 ? probe : direction(i+2).map(x=>x*(i===4?1e-54:1));
    const gardens=[["one","two"],["two","one"],["one"],["two","two"]][i%4];
    const query={...q,gardens,queryVector};
    const exact=await readVectorCandidates(read,query,true);
    const warm=await lookup(read,query);
    assert.equal(warm.hints,cold.hints);
    assert.deepEqual(warm.rows,exact);
    assert.ok(warm.rows.every(row=>gardens.includes(row.garden_slug)));
  }
  const other=await lookup(read,{...q,model:"second"});
  assert.notEqual(other.hints,cold.hints);
  assert.deepEqual(other.rows.map(r=>r.id),["model2"]);
  const short=await lookup(read,{...q,queryVector:[1,0]});
  assert.deepEqual(short.rows.map(r=>r.id),["short"]);
});

test("reusing a worker never serves stale vector or Garden membership, even across a write during a read",async t=>{
  const {db,read,insert,vector}=fixture(t);
  ensureVectorRevision(db);
  const q={gardens:["alpha"],model:"model",queryVector:[1,0]};
  insert("first","alpha",[1,0]); insert("second","beta",[1,0]);
  // Schema changes invalidate the cache. Ordinary writes to chat tables
  // and edits that leave the vector identity unchanged should not.
  db.exec("CREATE TABLE unrelated(n INTEGER)");
  const initial=await lookup(read,q);
  assert.deepEqual(initial.rows.map(r=>r.id),["first"]);
  db.exec("INSERT INTO unrelated VALUES(1); UPDATE semantic_chunks SET content='edited';");
  const same=await lookup(read,q);
  assert.equal(same.hints,initial.hints);
  assert.equal(same.rows[0].content,"edited");
  read.exec("BEGIN");
  try{
    const previous=snapshotHints(read,q.model,2);
    db.exec("UPDATE semantic_chunks SET garden_slug=CASE garden_slug WHEN 'alpha' THEN 'beta' ELSE 'alpha' END");
    assert.deepEqual(await readVectorCandidates(read,q,true,previous),same.rows);
  }finally{read.exec("COMMIT");}
  const next=await lookup(read,q);
  assert.notEqual(next.hints,initial.hints);
  assert.deepEqual(next.rows.map(r=>r.id),["second"]);
  vector.run("model","second","[-1,0]",null);
  assert.deepEqual((await lookup(read,q)).rows,[]);
  db.exec("UPDATE semantic_embedding_cache SET vector_json='[1,0]' WHERE content_hash='second'");
  assert.deepEqual((await lookup(read,q)).rows.map(r=>r.id),["second"]);
  db.exec("DELETE FROM semantic_embedding_cache WHERE content_hash='second'");
  assert.deepEqual((await lookup(read,q)).rows,[]);
  insert("last","alpha",[2,0]);
  assert.deepEqual((await lookup(read,q)).rows.map(r=>r.id),["last"]);
  db.exec("DELETE FROM semantic_chunks WHERE id='last'");
  assert.deepEqual((await lookup(read,q)).rows,[]);
  db.exec("DROP TRIGGER semantic_revision_semantic_chunks_UPDATE");
  db.exec("CREATE TRIGGER semantic_revision_semantic_unused AFTER UPDATE ON semantic_chunks BEGIN SELECT 1; END");
  assert.equal((await lookup(read,q)).hints,undefined);
  assert.equal(snapshotHints(read,q.model,2),undefined);
});

test("recreating a missing trigger invalidates changes made during a schema migration",async t=>{
  const {db,read,insert}=fixture(t);
  ensureVectorRevision(db);
  insert("one","alpha",[-1,0]);
  const q={gardens:["alpha"],model:"model",queryVector:[1,0]};
  const first=await lookup(read,q);
  assert.deepEqual(first.rows,[]);
  db.exec("DROP TRIGGER semantic_revision_semantic_embedding_cache_UPDATE");
  db.exec("UPDATE semantic_embedding_cache SET vector_blob=NULL, vector_json='[1,0]'");
  ensureVectorRevision(db);
  const last=await lookup(read,q);
  assert.notEqual(last.hints,first.hints);
  assert.deepEqual(last.rows.map(r=>r.id),["one"]);
});

test("pathological ties, out-of-range values and oversized indexes fall back to the full scan",()=>{
  const index=new VectorHints(2);
  const batch=index.collect(["same"],5000);
  for(let i=0;i<5000;i++) batch.add("same",String(i),[3,4]);
  batch.finish();
  assert.equal(index.candidates(["same"],[3,4]),undefined);
  assert.equal(index.candidates(["same"],[0,0]),undefined);
  assert.equal(index.candidates(["same"],[3,4,0]),undefined);
  assert.equal(index.candidates(["other"],[3,4]),undefined);
  assert.equal(index.collect(["huge"],1e9),undefined);
  for (const [slug,v] of [["infinite",[1,Infinity]],["tooSmall",[1e-127,0]]]) {
    const b=index.collect([slug],1);
    b.add(slug,"id",v);b.finish();
    assert.equal(index.candidates([slug],[1,0]),undefined);
  }
});
