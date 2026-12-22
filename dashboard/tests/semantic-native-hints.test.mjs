import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ensureVectorRevision, snapshotHints, VectorHints } from "../src/lib/semantic-vector-hints.ts";
import { prepareNativeHints, receiveVectorHints, tryNativeHints } from "../src/lib/semantic-native-hints.ts";
import { readVectorCandidates } from "../src/lib/semantic-vectors.ts";

const binary = process.env.BREADBOARD_TEST_VECTOR_READER;
const q = {gardens:["one","two"],model:"test",queryVector:[1,0]};

function packet() {
  const b=Buffer.alloc(8+28+2+8);
  b.write("BBV1");
  b.writeUInt32LE(2,4);
  b.writeDoubleLE(169,8);
  b.writeUInt32LE(0,16);
  b.writeDoubleLE(1/127,20);
  b.writeDoubleLE(1e-9,28);
  b[36]=127;
  b.write("END1",38);
  b.writeUInt32LE(1,42);
  return b;
}
async function* split(b,at) { yield b.subarray(0,at); yield b.subarray(at); }

test("native batches survive every pipe boundary and publish only after a clean exit",async()=>{
  for(let n=0;n<=packet().length;n++) {
    const hints=new VectorHints(2);
    const ok=await receiveVectorHints(split(packet(),n),Promise.resolve(true),q.gardens,1,hints);
    assert.ok(ok);
    assert.deepEqual(hints.candidates(q.gardens,q.queryVector),[{id:169,slug:"one"}]);
    assert.deepEqual(hints.candidates(["two"],q.queryVector),[]);
    assert.deepEqual(hints.candidates(["one"],[-1,0]),[]);
  }
  for(const change of [
    b=>b.fill(0,0,4),b=>b.fill(0,4,8),b=>b.fill(0,38,42),b=>b.fill(0,42,46),
    b=>b.fill(255,8,16), b=>b.fill(255,16,20), b=>b.fill(0,20,28),b=>b.fill(255,28,36),
    b=>b.subarray(0,30),b=>b.subarray(0,-1), b=>Buffer.concat([b,Buffer.of(0)]),
    b=>Buffer.concat([b.subarray(0,38),b.subarray(8)]), null,
  ]) {
    const hints=new VectorHints(2);
    const ok=await receiveVectorHints(split(change?change(packet()):packet(),7),Promise.resolve(!!change),q.gardens,1,hints);
    assert.equal(ok,false);
    assert.equal(hints.candidates(q.gardens,q.queryVector),undefined);
  }
});

function open(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"vector reader "));
  fs.mkdirSync(path.join(root,"database"));
  const file=path.join(root,"database","brain.db");
  const db=new Database(file);
  db.pragma("journal_mode=WAL");
  db.exec(`CREATE TABLE semantic_chunks (id TEXT PRIMARY KEY, garden_slug TEXT, content_hash TEXT, content TEXT);
    CREATE INDEX idx_semantic_chunks_garden_page ON semantic_chunks(garden_slug,content);
    CREATE INDEX idx_semantic_chunks_content_hash ON semantic_chunks(content_hash);
    CREATE TABLE semantic_embedding_cache (model TEXT, content_hash TEXT, vector_json TEXT, vector_blob BLOB, PRIMARY KEY(content_hash,model));`);
  const read=new Database(file,{readonly:true});
  t.after(()=>{read.close();db.close();fs.rmSync(root,{recursive:true,force:true});});
  ensureVectorRevision(db);
  return {db,read,root};
}

test("tiny scopes and unrelated files stay on the original reader",async t=>{
  const {read,root}=open(t);
  read.exec("BEGIN");
  const hints=snapshotHints(read,q.model,2);
  assert.equal(await prepareNativeHints(read,q,hints,path.join(root,"missing"),root),false);
  assert.equal(await prepareNativeHints(read,q,hints,path.join(root,"missing"),path.dirname(root)),false);
  assert.deepEqual(hints.missing(q.gardens),q.gardens);
  assert.deepEqual(await readVectorCandidates(read,q,true,hints),[]);
});

test("a rowid-only migration invalidates native directions, even through the oid alias",async t=>{
  const {db,read}=open(t);
  db.exec("INSERT INTO semantic_chunks VALUES('a','one','hash','example')");
  read.exec("BEGIN");
  const hints=snapshotHints(read,q.model,2);
  read.exec("COMMIT");
  db.exec("UPDATE semantic_chunks SET oid=169 WHERE id='a'");
  read.exec("BEGIN");
  assert.notEqual(snapshotHints(read,q.model,2),hints);
});

test("the built Rust reader and the exact scan return identical evidence across revisions, scopes and ties",
  {skip:binary?false:"Set BREADBOARD_TEST_VECTOR_READER to the isolated release binary"}, async t=>{
  const {db,read,root}=open(t);
  const row=db.prepare("INSERT INTO semantic_chunks VALUES(?,?,?,?)");
  const vector=db.prepare("INSERT INTO semantic_embedding_cache VALUES(?,?,?,?)");
  const floats=v=>Buffer.from(Float32Array.from(v).buffer);
  const d=23;
  const direction=i=>Array.from({length:d},(_,j)=>Math.sin((j+7)*(i+.41))+.3*Math.cos(j+i));
  const reference=direction(0);
  db.transaction(()=>{
    for(let i=0;i<32_000;i++) {
      const key="hash"+Math.floor(i/2);
      row.run((i%3?"z":"\u{1F34E}")+(32000-i),i%2?"one":"two",key,"example "+i);
      if(i%2)continue;
      const v=i<128?reference:i<300?reference.map((x,j)=>x+1e-7*(j%3)):direction(i);
      vector.run("test",key,"[]",floats(v));
    }
    for (const [id,slug,values] of [
      ["outside","private",reference],["wrong","two",[1,0]],["zero","one",new Array(d).fill(0)],
      ["invalid","one",new Array(d).fill(NaN)],["tiny","one",reference.map(v=>v*1e-37)],
      ["huge","one",reference.map(v=>v*1e37)],
    ]) {
      row.run(id,slug,id,id);vector.run("test",id,"[]",floats(values));
    }
    row.run("missing","one","missing","missing vector");
    vector.run("other","missing","[]",floats(reference));
  })();
  const base={...q,queryVector:reference};
  read.exec("BEGIN");
  const original=await readVectorCandidates(read,base,true);
  const hints=snapshotHints(read,q.model,d);
  assert.equal(await prepareNativeHints(read,base,hints,binary,root),true);
  assert.deepEqual(await readVectorCandidates(read,base,true,hints),original);
  assert.ok(hints.candidates(q.gardens,reference).every(hit=>typeof hit.id==="number"));
  assert.deepEqual(hints.missing(["private","one"]),["private"]);
  assert.equal(await prepareNativeHints(read,base,hints,binary,root),false);
  for(const [i,gardens] of [["one"],["two","one"],["one","one","two"],["two"],["two","one"]].entries()) {
    const query={...base,gardens,queryVector:i===1?reference:direction(i*7+1)};
    const expected=await readVectorCandidates(read,query,true);
    assert.equal(expected.length,60);
    assert.deepEqual(await readVectorCandidates(read,query,true,hints),expected);
  }
  read.exec("COMMIT");

  db.exec("UPDATE semantic_chunks SET garden_slug='private' WHERE id='z31999'");
  read.exec("BEGIN");
  const changed=snapshotHints(read,q.model,d);
  assert.notEqual(changed,hints);
  // A concurrent indexing commit reaches the new connection before it
  // reaches this transaction. That entire native batch must be rejected.
  db.exec("UPDATE semantic_chunks SET garden_slug='private' WHERE id='z31998'");
  assert.equal(await prepareNativeHints(read,base,changed,binary,root),false);
  assert.deepEqual(changed.missing(q.gardens),q.gardens);
  const expected=await readVectorCandidates(read,base,true);
  assert.deepEqual(await readVectorCandidates(read,base,true,changed),expected);
  read.exec("COMMIT");

  db.prepare("UPDATE semantic_embedding_cache SET vector_json=?,vector_blob=NULL WHERE content_hash='hash99'").run(JSON.stringify(reference));
  read.exec("BEGIN");
  const legacy=snapshotHints(read,q.model,d);
  assert.equal(await prepareNativeHints(read,base,legacy,binary,root),false);
  assert.deepEqual(legacy.missing(q.gardens),q.gardens);
  assert.deepEqual(await readVectorCandidates(read,base,true,legacy),await readVectorCandidates(read,base,true));
  read.exec("COMMIT");

  // Test through the same resolution used in the worker, including a
  // missing executable. Environment variables are local to this test.
  const exe=process.env.BREADBOARD_GARDEN_VECTOR_READER, data=process.env.BREADBOARD_DATA_DIR;
  const restore=(k,v)=>{if(v===undefined)delete process.env[k];else process.env[k]=v;};
  t.after(()=>{restore("BREADBOARD_GARDEN_VECTOR_READER",exe);restore("BREADBOARD_DATA_DIR",data);});
  db.prepare("UPDATE semantic_embedding_cache SET vector_blob=? WHERE content_hash='hash99'").run(floats(reference));
  read.exec("BEGIN");
  const last=snapshotHints(read,q.model,d);
  process.env.BREADBOARD_DATA_DIR=root;
  process.env.BREADBOARD_GARDEN_VECTOR_READER=path.join(root,"breadboard-runtime.exe");
  assert.equal(await tryNativeHints(read,base,last),false);
  process.env.BREADBOARD_GARDEN_VECTOR_READER=path.toNamespacedPath(binary);
  assert.equal(await tryNativeHints(read,base,last),true);
  assert.deepEqual(await readVectorCandidates(read,base,true,last),await readVectorCandidates(read,base,true));
});
