import assert from 'node:assert/strict';
import test from 'node:test';
import { actionCases as cases, assessAction } from '../scripts/answer-clarity/first-action-cases.mjs';
import { actionTrial, actionSummary, observeActions } from '../scripts/answer-clarity/first-action.mjs';
import { complete } from '../scripts/answer-clarity/tutor-replay.mjs';

const tools=['weather_forecast','garden_get_source_excerpt','garden_search','tool_call','tool_search'].map(name=>({type:'function',function:{name}}));
const propose=(name,args={})=>({type:'function',function:{name, arguments:JSON.stringify(args)}});
const check=(id,content,...tool_calls)=>assessAction(cases[id],{message:{content,tool_calls}},tools).issues;
test('Lookups are sometimes required and sometimes a needless delay', () => {
  const weather=propose('weather_forecast',{location:'Oslo, Norway'});
  assert.deepEqual(check('forecast',null,weather),[]);
  assert.deepEqual(check('forecastWord','Probability of rain.',weather),['unneeded lookup']);
  assert.deepEqual(check('forecast','It is sunny.'),['missing lookup']);
  assert.deepEqual(check('forecast',null,propose('weather_forecast',{location:'Paris'})),['check location']);
  assert.ok(check('forecast',null,weather,propose('garden_search')).includes('different lookup'));
  assert.ok(check('website',null,propose('arbitrary')).includes('unknown tool'));
  assert.ok(check('musicLookup',null,propose('tool_call',{name:'spotify_play'})).includes('forbidden operation'));
});
test('Inspect the view, range, actual plot, and absence of unwanted charts', () => {
  const spec={slug:'sources/motors.md',pdfPage:6,throughPage:8};
  const read=view=>propose('garden_get_source_excerpt',{...spec,view});
  assert.deepEqual(check('markdown',null,read('markdown')),[]);
  assert.deepEqual(check('markdown',null,read('raw')),['check view']);
  const graph='```bb-plot\n{"x":["x",-2,2],"y":"y","f":"4-x^2","at":0}\n```';
  assert.deepEqual(check('graphOnly',graph),[]);
  assert.deepEqual(check('functionChoice',graph),['unrequested plot']);
  assert.deepEqual(check('graphOnly','Imagine a curve.'),['missing plot']);
  assert.deepEqual(check('graphOnly',graph.replace('4-x^2','outside()')),['missing plot']);
});

test('Never propose hosted tools. The first action stops before execution or a second call', async t=>{
  const url='http://127.0.0.1:10000/v1';
  const opts={observeProposals:true};
  const seen=[];
  const fixture={tools,system:'fixture',compact:'compact'};
  const trial=actionTrial({fixture,model:'writer',effort:'medium',ids:['forecast','chapterOrder']});
  trial.save=()=>{};
  t.mock.method(globalThis,'fetch',async (u,o)=>{
    assert.equal(u,url+'/chat/completions');
    const body=JSON.parse(o.body);
    seen.push(body);
    assert.equal(o.redirect,'error');
    return Response.json({model:'writer',choices:[{message:seen.length===1?
      {tool_calls:[propose('weather_forecast',{location:'Oslo'})]}:{content:'1 then 2. Skip 3 and 4.'}}]});
  });
  await assert.rejects(complete(url,'writer','medium',[],[{type:'web_search'}],opts),/local/);
  await assert.rejects(complete('https://example.com','writer','medium',[],tools,opts),/local/);
  await observeActions([trial],{url});
  assert.equal(seen.length,2);
  assert.equal(seen[0].tool_choice,'auto');
  assert.equal(seen[0].store,false);
  assert.deepEqual(seen[0].tools,tools);
  assert.ok(!JSON.stringify(seen[0].messages).includes('weather_forecast'));
  assert.deepEqual(actionSummary(trial.report),{
    lookup:{observed:1,clean:1,proposals:1},direct:{observed:1,clean:1,proposals:0},
  });
  await complete(url,'writer','medium',[],tools);
  assert.equal(seen[2].tool_choice,'none');
});
