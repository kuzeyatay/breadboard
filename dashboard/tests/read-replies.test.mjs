import '../scripts/learn-worker-import-hook.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { reuseCases } from '../scripts/answer-clarity/reuse-cases.mjs';
import { probes } from '../scripts/answer-clarity/reuse-probes.mjs';
import { tutorMessages } from '../scripts/answer-clarity/tutor-replay.mjs';
import { probeQueue, readable, readerInput, scoreProbe, summarize } from '../scripts/answer-clarity/read-replies.mjs';
import { checkFirstTurn } from '../scripts/answer-clarity/first-turn-checks.mjs';

const ids=Object.keys(reuseCases);
const fixture={system:'Instruction',compact:'Test'};
const asJson=(result,support)=>JSON.stringify({result,support});

test('the writer has no withheld question, the reader has only the reply and the new question',()=>{
  assert.deepEqual(Object.keys(probes),ids);
  assert.equal(ids.length,32);
  for (const id of ids) {
    const spec=reuseCases[id],probe=probes[id];
    const writer=JSON.stringify(tutorMessages(fixture,spec,'delivered'));
    for (const name of ['question','sufficient','incomplete']) {
      assert.ok(probe[name] && !writer.includes(probe[name]),id);
    }
    const guard='REVIEW_ONLY_'+id;
    const reader=readerInput('reply',{...probe,key:guard,sufficient:guard,incomplete:guard});
    assert.deepEqual(JSON.parse(reader[1].content),{reference:'reply',question:probe.question});
    assert.ok(!JSON.stringify(reader).includes(guard));
    assert.notEqual(probe.key,'?');
    assert.ok(probe.sufficient!==probe.incomplete);
  }
});

test('apply a changed input and require real quotations for any claimed support',()=>{
  const text='They charge 3×5 each. The result in this case is 15.';
  assert.equal(scoreProbe(asJson('−15',['3×5']),text,'-15').status,'matched');
  assert.equal(scoreProbe(asJson('15',['3×5']),text,'-15').status,'wrong');
  assert.equal(scoreProbe(asJson('15',['3×6']),text,'15').status,'bad-quote');
  assert.equal(scoreProbe(asJson('15',[]),text,'15').status,'bad-quote');
  assert.equal(scoreProbe(asJson('?',[]),text,'15').status,'insufficient');
  assert.equal(scoreProbe(asJson('?',[]),text,'?').status,'withheld');
  assert.equal(scoreProbe(asJson('15',['3×5']),text,'?').status,'unsupported');
  assert.equal(scoreProbe('not JSON',text,'15').status,'malformed');
  assert.equal(scoreProbe(asJson('15',['  ']),text,'15').passed,false);
  assert.equal(scoreProbe(asJson('aBc', ['3×5']),text,'ABC').passed,true);
});

test('controls are independent and a changed or partial answer set cannot substitute for a pair',()=>{
  const controls=[{name:'sufficient'},{name:'incomplete'}];
  const queue=probeQueue(ids,controls);
  assert.equal(queue.length,64);
  assert.equal(new Set(queue.map(q=>q.slot)).size,64);
  assert.deepEqual(queue.slice(0,4).map(q=>q.name),['sufficient','incomplete','incomplete','sufficient']);
  const rows={};
  for (const q of queue) {
    const support=q.expected==='?'?[]:[probes[q.id].sufficient];
    rows[q.slot]={request:createHash('sha256').update(JSON.stringify(q.messages)).digest('hex'),raw:asJson(q.expected,support)};
  }
  const summary=summarize(queue,rows);
  for (const arm of controls) assert.equal(summary[arm.name].pass,32);
  rows[queue[0].slot].request='different';
  assert.throws(()=>summarize(queue,rows),/mismatch/);
  assert.throws(()=>probeQueue([ids[0],ids[0]],controls),/unique/);
  assert.throws(()=>probeQueue(ids,[{name:'before',answers:{}}]),/nonempty/);
  assert.throws(()=>probeQueue(ids,[...controls,...controls]),/Duplicate/);
});

const figure=(x,y,f,at)=>'```bb-plot\n'+JSON.stringify({x,y,f,at})+'\n```';

test('the reference gives plotted labels and marks, never the hidden drawing program',()=>{
  const fence=figure(['t (s)',0,4],'P (marks)','11+4*x-x^2',2);
  const result=readable('Start.\n'+fence+'\nEnd.');
  assert.ok(result.startsWith('Start.')&&result.endsWith('End.'));
  assert.match(result,/"legend":\["\(2, 15\)"\]/);
  assert.match(result,/"vertical":"P \(marks\)"/);
  const rounded=readable(figure(['u',0,2],'h','x/3',1));
  assert.match(rounded,/\(1, 0\.333333\)/);
  assert.doesNotMatch(rounded,/0\.3333333/);
  assert.doesNotMatch(result,/bb-plot|4\*x/);
  assert.equal(readable(fence.replace('11+4*x-x^2','unavailable(x)')),'');
  assert.equal(readable(fence.slice(0,-3)),'');
});

test('eight new laws fit the local renderer and a value on the wrong curve cannot pass',()=>{
  const plots={
    panel:figure(['t (s)',0,4],'P (marks)','11+4*x-x^2',2),
    poster:figure(['w (cm)',0,9],'area (cm²)','4*x*(9-x)',4.5),
    packets:figure(['extra lines',0,12],'ms','2400/(4+x)',4),
    film:figure(['t (min)',0,12],'L (cd/m²)','90-80*2^(-x/3)',3),
    booths:figure(['prints',0,10],'tokens',{M:'14+2*x',K:'2+5*x'},4),
    wheel:figure(['t (s)',0,8],'height (cm)','6+4*cos(pi*x/4)',4),
    beacon:figure(['t (s)',0,10],'distance (m)','sqrt(81+4*x^2)',6),
    tint:figure(['turns',0,6],'Y (units)','64-4*(x-4)^2',4),
  };
  const curves=Object.values(reuseCases).filter(spec=>spec.graph);
  assert.equal(curves.length,Object.keys(plots).length);
  for (const spec of curves) {
    const result=checkFirstTurn(spec,plots[spec.graph]);
    assert.equal(result.graph,'matched',spec.graph);
    assert.deepEqual(result.flags,['inspect-working'],spec.graph);
  }
  assert.equal(checkFirstTurn(reuseCases.useWheel,plots.wheel.replace('pi*x/4','pi*x/2')).graph,'review-values');
});
