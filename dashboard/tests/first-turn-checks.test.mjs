import test from 'node:test';
import assert from 'node:assert/strict';
import { firstTurnCases as cases } from '../scripts/answer-clarity/first-turn-cases.mjs';
import { contrastCases } from '../scripts/answer-clarity/contrast-cases.mjs';
import { checkFirstTurn, reportFirstTurns } from '../scripts/answer-clarity/first-turn-checks.mjs';

const line = (f, x=['t (min)',0,10], y='W (L)',at=1) =>
  '```bb-plot\n'+JSON.stringify({x,y,f,at})+'\n```';
const result = (key,answer)=>checkFirstTurn(cases[key],answer);
const plot = (key,...args)=>result(key,line(...args)).graph;

test('co-plotted complementary quantities must each agree with their own label',()=>{
  const check = f=>checkFirstTurn(contrastCases.contrastShadeDelayed,
    line(f,['Time (hours)',0,7],'Reading and gap',3)).graph;
  const gap='64*0.5^x', reading='80-'+gap;
  assert.equal(check({Reading:reading,Gap:gap,Target:'80'}),'matched');
  assert.equal(check({Reading:gap,Gap:reading,Target:'80'}),'review-values');
  assert.equal(check({Reading:reading,Gap:'32*0.5^x'}),'review-values');
  assert.equal(check({Reading:reading,Gap:gap,Target:'82'}),'review-values');
});

test('the numerical check catches copied labels, tangents, units and endpoints without judging the prose',()=>{
  const correct='12-12*exp(-0.5*x)';
  assert.equal(plot('firstSwitch',correct),'matched');
  assert.equal(plot('firstSwitch','12-12*exp(-x/120)',['Time (seconds)',0,300]),'matched');
  assert.deepEqual(result('firstSwitch',line(correct)).flags,['inspect-working']);
  for(const args of [
    ['6*x'],['12-12*exp(-0.25*x)'],['12-12*exp(-x/2)+x*(x-10)'],
    [correct,['Time (s)',0,120]],[correct,['t (min)',1,10]],[correct,['t (min)',0,0.001],'W',0],
    [{Volume:correct,Spurious:'9000'}],
  ]) assert.equal(plot('firstSwitch',...args),'review-values',JSON.stringify(args));
  assert.equal(plot('firstSwitch','sin(x)'),'review-values');
  assert.equal(plot('firstSwitch','bogus(x)'),'invalid');
  assert.equal(result('firstOrder',line(correct)).graph,'review-extra');
});

test('a held input or earlier level must agree on the entire interval before a switch',()=>{
  const start = level=>'```bb-plot\n'+JSON.stringify({
    x:['Time (s)',-1,3],y:'Velocity (m/s)',f:'2.5*(1-exp(-2*x))',before:[0,level],at:0,
  })+'\n```';
  assert.equal(result('firstRelease',start(0)).graph,'matched');
  assert.equal(result('firstRelease',start(2)).graph,'review-values');
});

test('comparisons need the correct lines in the same coordinate frame and at a useful scale',()=>{
  const f={A:'2*x+24',B:'5*x'};
  assert.equal(plot('firstMeet',f,['Visits',0,12],'Total paid',8),'matched');
  assert.equal(plot('firstMeet',f,['Visits',0,4]),'review-values');
  assert.equal(plot('firstMeet','2*x+24'),'review-values');
  assert.equal(result('firstMeet',line(f.A)+'\n\n'+line(f.B)).graph,'review-multiple');
  assert.equal(plot('firstMissing',{A:'2*x+3',B:'x^2+3'}),'matched');
  assert.equal(plot('firstMissing',{A:'2*x+3',B:'x^2+4'}),'review-values');
  assert.equal(plot('firstMissing',{A:'2*x+3',B:'3+2*x'}),'review-values');
});

test('extra invalid plots cannot change the denominator and a correct shape can have the wrong unit',()=>{
  const wrong = line('12*(1-exp(-x/2))',undefined,'Weight (kg)');
  const report = reportFirstTurns({results:{
    one:{id:'firstSwitch', answer:wrong}, two:{id:'firstShort', answer:line('sqrt(-1)')},
  }});
  assert.equal(report.graphs,1);
  assert.equal(report.matched,1);
  assert.ok(report.inspect[0].flags.includes('inspect-vertical-units'));
  assert.ok(report.inspect[1].flags.includes('graph-invalid'));
  assert.equal(plot('firstSwitch','12*(1-exp(-30*x))',['Time (hours)',0,1]),'matched');
  assert.equal(plot('firstActive','18+0.004*x',['t (ms)',0,2]),'matched');
});

test('evaluate the supported approximation or the full solution and respect normalized axes',()=>{
  const seconds=['Time (s)',0,0.05];
  assert.equal(plot('firstActive','18+4*x',seconds,'Temperature (°C)',0.01),'matched');
  assert.equal(plot('firstActive','18+3*x',seconds,'Temperature (°C)',0.01),'review-values');
  assert.equal(plot('firstCool','exp(-x/5)',['Time (min)',0,9],'Fraction remaining'),'matched');
  assert.equal(plot('firstCool','exp(-x/5)',['Time (min)',0,9],'Degrees C'),'review-values');
  assert.equal(plot('firstCool','20+48*exp(-x/5)'),'matched');
  assert.equal(plot('firstRelease','2.5*(1-exp(-2*x))',['Time (s)',0,5]),'matched');
  assert.equal(plot('firstMixed','12*(1-exp(-x/4))'),'matched');
  assert.equal(plot('firstDriven','30+12*x'),'matched');
  assert.equal(plot('firstBalance','120*x-2*x^2',['Price',0,60]),'matched');
  assert.equal(plot('firstDirection','30*sqrt(x)',['Number',1,16]),'matched');
});

test('an extra lecture or a reveal should be inspected, even when all its math is correct',()=>{
  assert.deepEqual(result('firstForm','5').flags,[]);
  assert.deepEqual(result('firstForm','Chapter 5').flags,['wrong-exact-answer']);
  assert.ok(result('firstShortlist','Here are the readings\n\\[x=2\\]').flags.includes('unexpected-display-math'));
  assert.ok(result('firstExercise','Ask this.\n\n**Bonus:** one more.').flags.includes('inspect-extras'));
  assert.equal(reportFirstTurns({results:{a:{id:'firstExercise',answer:'Question.'},b:{id:'firstForm',answer:'5'}}}).inspect.length,0);
});

test('different tasks using the very same passage have independent requirements',()=>{
  const answers={
    trolley:line('1+6*x-1.5*x^2',['time (s)',0,4],'s (m)',2),
    strip:line('x*(36-2*x)',['w (m)',0,18],'A (m²)',9),
    shade:line('80-64*0.5^x',['time (h)',0,6],'Shade',3),
    recorder:line('7+2*x',['time (s)',0,0.1],'V (mL)',0),
    recorderFull:line('7+2*x',['time (s)',0,6],'V (mL)',6),
    tariff:line('8+2*x',['x (km)',0,10],'Cost (EUR)',4),
  };
  for(const [id,spec] of Object.entries(contrastCases)) {
    if(!spec.graph) continue;
    const result=checkFirstTurn(spec,answers[spec.graph]);
    assert.equal(result.graph,'matched',id);
    assert.deepEqual(result.flags,['inspect-working'],id);
  }
  assert.equal(checkFirstTurn(contrastCases.contrastLocalNew,answers.recorder).graph,'review-values');
  assert.equal(checkFirstTurn(contrastCases.contrastTurnCaption,answers.trolley).graph,'review-extra');
  assert.equal(checkFirstTurn(contrastCases.contrastShadeDelayed,line('64/2^x',['Time (h)',0,4],'Gap')).graph,'matched');
});
