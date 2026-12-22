import { strict as assert } from 'node:assert';
import test from 'node:test';
import { followSource, mockSource, sourceCases, sourceTrial } from '../scripts/answer-clarity/source-route-replay.mjs';

const call=(name,args={}) => ({type:'function',id:'fixture-'+name,function:{name,arguments:JSON.stringify(args)}});
const proposal=c => ({choices:[{message:{tool_calls:[c]}}]});
const answer=content => ({choices:[{message:{content}}]});
const sequence=(spec,...steps)=>followSource(spec,[],async()=>steps.shift());
const pages = {slug:'sources/motors.md',pdfPage:6,throughPage:8,view:'markdown'};
const excerpt = args=>call('garden_get_source_excerpt',{...pages,...args});

test('the simulation uses real Markdown range slicing and the active Garden default',()=>{
  const active = sourceCases['active-conversion'];
  const result = mockSource(active, excerpt());
  assert.equal(result.ok,true);
  assert.match(result.data.content,/KD-71[^]*835/);
  assert.doesNotMatch(result.data.content,/934|obsolete|fast run|KK-80/);
  for (const args of [{gardenId:'other'},{scope:'all'},{pdfPage:4},{throughPage:9},{view:'page_index'}]) {
    assert.equal(mockSource(active,excerpt(args)).ok,false);
  }
  assert.equal(mockSource(active,call('terminal_execute_command')).ok,false);
  assert.equal(mockSource(active,{type:'function',function:{arguments:'bad'}}).ok,false);
});

test('the same listing is necessary when only the name is known and wasteful in the active Garden',async()=>{
  const read = proposal(excerpt({gardenId:'shop-lab'}));
  const list = proposal(call('garden_list'));
  const end = answer('KD-71 and 835 rpm');
  const known = sourceCases['active-conversion'];
  const unknown = sourceCases['named-conversion'];
  assert.equal(mockSource(unknown,excerpt()).ok,false);
  const named = await sequence(unknown,list,read,end);
  assert.deepEqual(named.issues,[]);
  assert.equal(named.steps.length,3);
  assert.deepEqual((await sequence(known,proposal(excerpt()),end)).issues,[]);
  assert.deepEqual((await sequence(known,list,proposal(excerpt()),end)).issues,['extra listing']);
  assert.deepEqual((await sequence(known,proposal(excerpt()),answer('KK-80 at 802 rpm'))).issues,['check answer']);
  assert.deepEqual((await sequence(known,end)).issues,['missing evidence']);
});

test('a search must stay in scope and a note read must resolve the requested page',async()=>{
  const hit = call('garden_search',{query:'copper pendulum'});
  const note = call('garden_get_page',{slug:'theory/spring'});
  assert.deepEqual((await sequence(sourceCases['active-search'],proposal(hit),answer('clock-trial.md'))).issues,[]);
  assert.deepEqual((await sequence(sourceCases['active-note'],proposal(note),answer('SJ-318'))).issues,[]);
  const repeat = await sequence(sourceCases['active-note'],proposal(note),proposal(note),answer('SJ-318'));
  assert.deepEqual(repeat.issues,['repeated read']);
  const tooMany = await sequence(sourceCases['active-search'],proposal(hit),proposal(hit),proposal(hit));
  assert.equal(tooMany.steps.length,3);
  assert.ok(tooMany.issues.includes('missing answer'));
});

test('dry runs use only the supplied synthetic messages and live runs disallow remote gateways',async()=>{
  const opts = {fixture:{tools:[]},model:'test',effort:'low',messages:spec=>[spec.question]};
  const dry = await sourceTrial(opts);
  assert.deepEqual(dry.results,{});
  assert.match(dry.key,/^[a-f0-9]{64}$/);
  await assert.rejects(sourceTrial({...opts,url:'https://example.org/v1',out:'never-written.json'}),/local ChatMock/);
});
