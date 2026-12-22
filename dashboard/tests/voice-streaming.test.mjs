import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import Database from 'better-sqlite3';

const root=new URL('../src/',import.meta.url);
const source=fs.readFileSync(new URL('lib/speech/voice-conversation.ts',root),'utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const exports={};
new Function('exports','require',compiled)(exports,()=>({responseTextForSpeech:async text=>text}));
const {createVoiceNarrationQueue}=exports;
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('public voice sentences start before final text, then cross tool boundaries without replay',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const spoken=[];
  const queue=createVoiceNarrationQueue({startIndex:0,streamAnswers:true,speak:async item=>spoken.push(item),onIdle:()=>{},onError:error=>{throw error;}});
  try {
    const intro="I'll check the current forecast for you. ";
    queue.update([{role:'assistant',content:'',voiceStream:{text:intro,segment:0}}],true);
    t.mock.timers.tick(exports.VOICE_ANSWER_COALESCE_MS);
    await tick();
    assert.equal(spoken.length,1);
    assert.equal(spoken[0].text,intro.trim());
    assert.equal(spoken[0].final,false);
    queue.update([{role:'assistant',content:'',progressNotes:[intro],voiceStream:{text:intro,segment:0}}],true);
    await tick();
    assert.equal(spoken.length,1,'classifying a spoken segment as progress does not speak it again');
    const answer='Rain is expected in the afternoon. ';
    queue.update([{role:'assistant',content:'',progressNotes:[intro],voiceStream:{text:answer,segment:1}}],true);
    t.mock.timers.tick(exports.VOICE_ANSWER_COALESCE_MS);
    await tick();
    assert.equal(spoken.length,2);
    assert.equal(spoken[1].text,answer.trim());
    // The canonical API refresh deliberately has no ephemeral voice fields.
    queue.update([{role:'assistant',content:answer+'Take an umbrella.',progressNotes:[intro]}],false);
    await tick();
    assert.equal(spoken.length,3);
    assert.equal(spoken[2].text,'Take an umbrella.');
    assert.equal(spoken[2].final,undefined);
  } finally {queue.cancel();}
});

test('interrupting the voice stream aborts the playing phrase and discards queued and late words',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const spoken=[];let signal;
  const queue=createVoiceNarrationQueue({startIndex:0,streamAnswers:true,speak:async(item,s)=>{spoken.push(item);signal=s;await new Promise(resolve=>s.addEventListener('abort',resolve,{once:true}));},onIdle:()=>{},onError:error=>{throw error;}});
  const text='Here is the first sentence of the story. Here is a second sentence that must never be played. ';
  queue.update([{role:'assistant',content:'',voiceStream:{text,segment:0}}],true);
  t.mock.timers.tick(exports.VOICE_ANSWER_COALESCE_MS);
  assert.equal(spoken.length,1);
  queue.cancel();
  assert.equal(signal.aborted,true);
  queue.update([{role:'assistant',content:text+'The ending.',voiceStream:{text,segment:0}}],false);
  await tick();
  assert.equal(spoken.length,1);
});

function deltaDriver(text) {
  const bind = text.indexOf('  sink.reuseWhile(');
  const bound = text.indexOf('  // A pump can take over',bind);
  const start = text.indexOf('          if (event.type === "assistant.delta")');
  const end = text.indexOf('          } else if (event.type === "assistant.segment")', start);
  assert(bind >= 0 && bound > bind && start > bound && end > start);
  // Exercise the actual row refresh and delta branches together. Nothing
  // outside this in-memory database can dispatch a turn or produce speech.
  const source = `
    let streamRun,assistantMessageId,assistantText='',sawTurnOutput=false,forwardEvent=true,deltaSequence=0;
    const session={row:{id:1}}, sink={reuseWhile(){}}, narrationSegments=[], streamIntermediateResponses=true;
    const hermesMessageId = id => id;
    const getActiveRuntimeRun = () => getRuntimeRun("test");
    ${text.slice(bind,bound)}
    return { refresh:activeRunReference, poll(){streamRun ??= getActiveRuntimeRun();}, next(event) {
      for(const once of [0]){${text.slice(start,end)}}}
    }};`;
  const code = ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  return new Function("db","parseRuntimeRunDispatch","getRuntimeRun","emit",code);
}

test('only active voice turns emit speech and no delta reloads the full run', t => {
  const build = deltaDriver(fs.readFileSync(new URL('lib/hermes/event-stream.ts', root), 'utf8'));
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE hermes_runs (id TEXT PRIMARY KEY, status TEXT, dispatch_json TEXT)");
  const upsert = db.prepare("INSERT OR REPLACE INTO hermes_runs VALUES ('test', ?, ?)");
  const get = db.prepare("SELECT * FROM hermes_runs WHERE id = ?");
  let parses = 0, reads = 0;
  const emitted = [];
  const driver = build(db, row => { parses++; return JSON.parse(row.dispatch_json); },
    id => { reads++; return get.get(id); }, event => emitted.push(event));
  const next = () => driver.next({type:'assistant.delta',payload:{text:'word'},messageId:'m'});
  assert.deepEqual(driver.refresh(), {}, "SSE can connect before the message POST");
  upsert.run("active", JSON.stringify({ voice: true, clientMessageId: "m", runtimeText: "prompt".repeat(5000) }));
  assert.equal(driver.refresh().messageId, "m");
  const bound = { reads, parses };
  for (let i=0; i<100; i++) next();
  assert.equal(emitted.length, 100);
  assert.equal(emitted[0].type, 'assistant.voice.delta');
  assert.equal(emitted.at(-1).payload.text, "word".repeat(100));
  upsert.run("cancelled", '{"voice":true}');
  next();
  assert.equal(emitted.length, 100, 'Stop takes effect before another refresh');
  assert.deepEqual({ reads, parses }, bound);
  upsert.run("active", '{"voice":false}');
  driver.refresh();
  next();
  assert.equal(emitted.length, 100, 'typed turns do not send speech');
  upsert.run("active", '{"voice":true}');
  driver.refresh();
  next();
  assert.equal(emitted.length, 101);
  const lazy = build(db, row => JSON.parse(row.dispatch_json), id => get.get(id), event => emitted.push(event));
  lazy.poll();
  lazy.next({type:'assistant.delta',payload:{text:'early'},messageId:'m'});
  assert.equal(emitted.at(-1).payload.text, "early", "the dispatch timer can discover the run first");
  db.exec("DELETE FROM hermes_runs");
  next();
  assert.equal(emitted.length, 102);
});

test('the client speech channel leaves the normal response text stable',()=>{
  const text=fs.readFileSync(new URL('app/components/hermes/use-agent-session.ts',root),'utf8');
  const start=text.indexOf('            case "assistant.voice.delta":');
  const end=text.indexOf('            case "assistant.delta":',start);
  const code=ts.transpileModule('switch(event.type){'+text.slice(start,end)+'}',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  let committed;
  const result=new Function('event','payload','commit',`let assistant={content:'Stable previous text'};${code};return assistant;`)({type:'assistant.voice.delta'},{text:'Spoken now. ',segment:2},value=>{committed=value;});
  assert.equal(result.content,'Stable previous text');
  assert.deepEqual(committed.voiceStream,{text:'Spoken now. ',segment:2});
});

