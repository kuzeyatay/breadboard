import '../scripts/learn-worker-import-hook.mjs';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root=mkdtempSync(path.join(tmpdir(),'tutor-fixture-'));
process.env.BREADBOARD_DATA_DIR=root;
after(()=>rmSync(root,{recursive:true,force:true}));
const { coreCases, teachingCases, cases, tutorMessages, pairedQueue }=await import('../scripts/answer-clarity/tutor-replay.mjs');
const { dimensions, judgeInput, loadAnswers, parseReview, reviewKey, reviewQueue }=await import('../scripts/answer-clarity/tutor-review.mjs');
const { summarizeTutors }=await import('../scripts/answer-clarity/summarize-tutors.mjs');
const { sourceRead }=await import('../scripts/answer-clarity/source-dialogue.mjs');
const { teachingThreads, teachingTurn }=await import('../scripts/answer-clarity/teaching-threads.mjs');
const fixture={system:'Static fixture',compact:'End fixture'};

test('a summary may require reading the chart even when the question stays the same',()=>{
  const args={gardenId:'workshop',slug:'dispatch',view:'markdown'};
  const body=name=>sourceRead('garden_get_source_excerpt',args,true,name);
  assert.match(body('text').content,/16 returns \/ 200 deliveries/);
  assert.doesNotMatch(body('visual').content,/16 returns|200 deliveries/);
  for (const name of ['text','visual']) {
    assert.match(body(name).content,/No control group/);
    const read=a=>sourceRead('garden_get_source_figure',{...args,...a},true,name);
    assert.match(read({pdfPage:3}).visibleText,/16 returns \/ 200 deliveries/);
    assert.ok(read({pdfPage:3,slug:'outside'}).error);
    assert.ok(read({pdfPage:3,gardenId:'outside'}).error);
    assert.doesNotMatch(read({pdfPage:5}).visibleText,/van/i);
  }
  assert.ok(sourceRead('garden_get_source_figure',{...args,pdfPage:3},true).error);
});

test('the retrieval audit counts misses as zero reciprocal rank and keeps passage text private',async()=>{
  const {CASES}=await import('../scripts/retrieval-eval.mjs');
  const {summarizeLookup,withTypo}=await import('../scripts/answer-clarity/compare-gardens.mjs');
  for (const i of [0,1,2]) {
    assert.equal(withTypo('X_0 ABCDEFG 1234',i),undefined);
    const variant=withTypo('Explain folding by COMPASS',i);
    assert.match(variant,/^Explain [a-z]+ by COMPASS$/);
    assert.notEqual(variant,'Explain folding by COMPASS');
  }
  assert.equal(CASES.length,51);
  const result=summarizeLookup([1,0,2].map((rank,i)=>({rank,ms:100*i,tokens:10,semantic:i>0,text:'private'})));
  assert.deepEqual(result,{count:3,found:2,first:1,reciprocalRank:0.5,tokens:10,meanMs:100,medianMs:100,usedVectors:2});
  assert.deepEqual(summarizeLookup([]),{count:0});
});

test('a continuing lesson sees its own prior replies and never the next question', () => {
  let count = 0;
  for (const [id, { turns }] of Object.entries(teachingThreads)) {
    const transcript = [];
    for (const [i, turn] of turns.entries()) {
      const current = teachingTurn(id, transcript);
      assert.equal(current.question, turn.question);
      const messages = tutorMessages(fixture, current);
      assert.equal(messages.at(-1).content.includes('# loop_state'),Boolean(teachingThreads[id].tracked && i));
      if (id==='valve' && !i) assert.doesNotMatch(messages.at(-1).content,/receiver/);
      if (id==='valve' && i===1) {
        const content=messages.at(-1).content;
        assert.ok(content.indexOf('# loop_state') < content.indexOf('# automatically_retrieved_garden_evidence'));
        assert.match(content,/actually present in their source/);
      }
      assert.deepEqual(messages.filter(m => m.role === 'assistant').map(m => m.content),
        transcript.map(t => t.answer));
      for (const future of turns.slice(i + 1)) assert.ok(!messages.some(m => m.content.includes(future.question)));
      assert.ok(!JSON.stringify(messages).includes('REVIEW_ONLY'));
      transcript.push({ answer: 'Generated ' + id + ' ' + i, usage: 'REVIEW_ONLY' });
      count++;
    }
  }
  assert.equal(count, 35);
});

test('a reviewer can check the same source locations given to a writer',()=>{
  const writer=tutorMessages(fixture,cases.bindCard).at(-1).content;
  const prompt=locations=>JSON.parse(judgeInput('bindCard','first','second',false,locations).messages[1].content);
  for(const page of prompt(true).pages.filter(p=>p.garden===cases.bindCard.garden)){
    assert.ok(page.location.startsWith('/garden/'));
    assert.ok(writer.includes(page.location));
  }
  assert.ok(prompt(false).pages.every(p=>!p.location));
});

test('all synthetic student cases have a separate grading key that cannot reach the writer',()=>{
  assert.equal(Object.keys(coreCases).length,169);
  assert.equal(Object.keys(teachingCases).length,200);
  assert.equal(Object.keys(cases).length,673);
  for (const [id,spec] of Object.entries(cases)) {
    assert.ok(spec.question && spec.must && spec.trap,id);
    const messages=tutorMessages(fixture,spec);
    assert.deepEqual(tutorMessages(fixture,spec,"schema-control"),tutorMessages(fixture,spec,"delivered"),id);
    const guard='REVIEW_ONLY_'+id;
    assert.deepEqual(tutorMessages(fixture,{...spec,id:guard,skill:guard,must:guard,trap:guard,graph:guard,avoid:guard,exact:guard}),messages,id);
    assert.equal(messages[0].content,'Static fixture\n\nEnd fixture');
    assert.equal(messages.at(-1).role,'user');
    assert.equal(messages.length,spec.isolatedHighlight ? 4 : 2+2*(spec.history?.length??0));
    const input=judgeInput(id,'first response','second response');
    const review=JSON.parse(input.messages[1].content);
    assert.equal(review.must,spec.must);
    assert.equal(review.trap,spec.trap);
    assert.equal(review.question,spec.question);
    if (spec.screen) assert.match(review.screenWindow,/10:11–10:12/);
    assert.ok(!('id' in review || 'newFirst' in review || 'model' in review));
  }
});

test('the blind review sees the actual rendering, even for a wrong formula, in both presentation orders',()=>{
  const visible='```bb-plot\n{"x":["t (s)",0,5],"y":"W","f":"2*x"}\n```';
  const missing=visible.replace('2*x','unknown(x)');
  for (const flip of [true,false]) {
    const {newFirst,messages} = judgeInput('firstSwitch',visible,missing,flip);
    const data = JSON.parse(messages[1].content);
    assert.deepEqual(data.figures[newFirst?'A':'B'],['no graph']);
    assert.deepEqual(data.figures[newFirst?'B':'A'],['rendered']);
    assert.match(messages[0].content,/equivalent alternatives/);
  }
  assert.ok(!('figures' in JSON.parse(judgeInput('firstSwitch','a','b').messages[1].content)));
});

test('the page around the selection reaches the writer and reviewer, separately from the answer key', () => {
  const spec = cases.firstSwitch;
  const writer = tutorMessages(fixture,spec,'delivered').at(-1).content;
  const review = JSON.parse(judgeInput('firstSwitch','a','b').messages[1].content);
  for (const key of ['selection','prefix','suffix']) {
    assert.equal(review[key],spec[key]);
    assert.ok(writer.includes(spec[key]),key);
  }
  assert.equal(review.selectionSource,'page excerpt');
  assert.ok(!writer.includes(spec.must));
});

test('paired delivery arms have identical tools, context and evidence apart from the one response cue',async()=>{
  const {rangeCases} = await import('../scripts/answer-clarity/range-cases.mjs');
  const {TURN_CONTEXT_MARKER} = await import('../src/lib/hermes/prompt-budget.ts');
  const delivery={...fixture, system:fixture.system+TURN_CONTEXT_MARKER+'# server_capability_decision\nSample turn'};
  assert.equal(Object.keys(rangeCases).length,48);
  let changed=0;
  for (const [id,spec] of Object.entries(rangeCases)) {
    const full=tutorMessages(delivery,spec,'delivered');
    const base=tutorMessages(delivery,spec,'delivered-no-cue');
    assert.equal(full[0].content,base[0].content);
    for (const result of [full,base]) {
      assert.equal(result.length,2);
      assert.ok(result[1].content.includes(spec.question),id);
      assert.ok(!result[1].content.includes(spec.must),id);
      assert.equal(result[1].content.includes('recent_exact_conversation_messages'),!!spec.history?.length,id);
      for (const p of spec.pages??[]) assert.ok(result[1].content.includes(p.passage),id);
    }
    if (full[1].content!==base[1].content) {
      changed++;
      assert.ok(full[1].content.length>base[1].content.length,id);
    }
  }
  assert.ok(changed>0 && changed<48);
});

test('fresh-session trials place context next to the question, with held-out answers and grading keys',async()=>{
  const {deliveryCases} = await import('../scripts/answer-clarity/delivery-cases.mjs');
  const {contextShiftCases} = await import('../scripts/answer-clarity/context-shift-cases.mjs');
  const {TURN_CONTEXT_MARKER} = await import('../src/lib/hermes/prompt-budget.ts');
  const delivery={...fixture, system:fixture.system+TURN_CONTEXT_MARKER+'# server_capability_decision\nSample turn'};
  assert.equal(Object.keys(deliveryCases).length,32);
  assert.equal(Object.keys(contextShiftCases).length,32);
  for (const [id,spec] of Object.entries({...deliveryCases,...contextShiftCases})) {
    for (const variant of ['dropped','delivered','unabridged']) {
      const messages=tutorMessages(delivery,spec,variant);
      assert.deepEqual(messages.map(m=>m.role),['system','user']);
      assert.deepEqual(messages,tutorMessages(delivery,{...spec,id:'omit',skill:'omit',must:'omit',trap:'omit'},variant));
      const user = messages.at(-1).content;
      assert.ok(user.includes(spec.question),id);
      assert.equal(user.includes('<turn_context>'),variant!=='dropped',id);
      assert.equal(user.includes('recent_exact_conversation_messages'),variant!=='dropped'&&!!spec.history?.length,id);
      if (spec.parent===0) {
        assert.equal(user.includes('Drawer 43'),variant!=='dropped',id);
        assert.equal(user.includes('Drawer 31'),variant==='unabridged'||variant==='dropped',id);
        if (variant==='delivered') assert.match(user,/memory_query/);
      }
    }
  }
  const order=pairedQueue(['A','B','C'].map(arm=>({arm,requests:[1,2,3,4,5,6].map(id=>[id,[]]),report:{results:{}}})),[1,2,3,4,5,6],1);
  assert.equal(new Set(order.map(x=>x.trial.arm).join('').match(/.../g)).size,6);
});

test('paraphrases hold evidence fixed, then change context while holding the question fixed',async()=>{
  const {behaviorFamilies}=await import('../scripts/answer-clarity/behavior-cases.mjs');
  const {summarizeFamilies}=await import('../scripts/answer-clarity/summarize-tutors.mjs');
  const full=[1,1,1,1,1], miss=[1,1,1,0,1];
  assert.equal(Object.keys(behaviorFamilies).length,12);
  for(const {Plain,Indirect,Casual,Update} of Object.values(behaviorFamilies)){
    const item=cases[Casual], messages=tutorMessages(fixture,item);
    assert.equal(new Set([Plain,Indirect,Casual].map(id=>cases[id].question)).size,3);
    for (const id of [Plain,Indirect]){
      assert.equal(cases[id].must,item.must);
      assert.deepEqual(tutorMessages(fixture,{...cases[id],question:item.question}),messages);
    }
    assert.equal(cases[Update].question,item.question);
    assert.notEqual(cases[Update].must,item.must);
    assert.notDeepEqual(tutorMessages(fixture,cases[Update]),messages);
    const results={
      [Plain]:{before:full,after:full},[Casual]:{before:full,after:full},
      [Indirect]:{before:miss,after:full},
    };
    assert.equal(summarizeFamilies(results),undefined);
    results[Update]={before:full,after:miss};
    assert.deepEqual(summarizeFamilies(results),{groups:1,
      before:{paraphrases:0,update:1,all:0},after:{paraphrases:1,update:0,all:0}});
  }
});

test('paired runs balance order, keep variants separate and resume missing replies only',()=>{
  const ids=['a','b'];
  const trials=['on','off'].map(label=>({requests:ids.map(id=>[id,label+id]),report:{results:{}}}));
  const schedule=()=>pairedQueue(trials,ids,2).map(p=>p.messages+p.slot.slice(1));
  assert.deepEqual(schedule(),['ona.1','offa.1','offb.1','onb.1','offa.2','ona.2','onb.2','offb.2']);
  trials[0].report.results['a.1']={};
  assert.deepEqual(schedule().slice(0,2),['offa.1','offb.1']);
  assert.throws(()=>pairedQueue(trials,['b','a'],2),/Unmatched requests/);
});

test('ablations change only the supplied cues, keeping earlier messages and the task intact',()=>{
  for(const id of ['essayMinimal','renameAcrossChat','essayFromConfusion','linkedHighlight']){
    const trial=tutorMessages(fixture,cases[id]);
    const off=tutorMessages(fixture,cases[id],'without-continuity');
    assert.deepEqual(trial.slice(0,-1),off.slice(0,-1));
    assert.notEqual(trial.at(-1).content,off.at(-1).content,id);
    assert.equal(trial.at(-1).content.split('<turn_context>')[0],off.at(-1).content.split('<turn_context>')[0]);
  }
  for (const id of ['memoryLetter','essayFromConfusion','leadBuild']) {
    const full=tutorMessages(fixture,cases[id]);
    const off=tutorMessages(fixture,cases[id],'without-cue');
    assert.deepEqual(full.slice(0,-1),off.slice(0,-1));
    const closing='\n</turn_context>';
    assert.ok(off.at(-1).content.endsWith(closing));
    const prefix=off.at(-1).content.slice(0,-closing.length);
    assert.ok(full.at(-1).content.startsWith(prefix+'\n\n'),id);
  }
  assert.deepEqual(tutorMessages(fixture,cases.keepShort,'without-cue'),tutorMessages(fixture,cases.keepShort));
});

test('continuity probes preserve the old role, current convention, and corrected givens selectively',()=>{
  const cue=(id,variant)=>tutorMessages(fixture,cases[id],variant).at(-1).content;
  assert.match(cue('memoryLetter'),/Compare the letter.*role/);
  assert.doesNotMatch(cue('memoryLetter','without-continuity'),/Compare the letter/);
  assert.match(cue('memoryLatest'),/7 degrees and 2 degrees/);
  assert.doesNotMatch(cue('memoryLatest'),/4 degrees|5 degrees/);
  assert.match(cue('memorySign'),/d = 2 A. Positive means leaving/);
  assert.match(cue('memoryChange'),/Apply the latest change/);
  assert.match(cue('essayBridge'),/at least 1/);
  for(const id of ['memoryCase','memoryRestricted','memoryMultiple'])
    assert.equal(cue(id),cue(id,'without-continuity'),id);
});

test('the simulated tools expose only invented lectures and inclusive page ranges',()=>{
  const tool='garden_get_source_excerpt';
  for (const args of [{slug:'../workshop-4'},{slug:'workshop-4',gardenId:'personal'},{slug:'https://example.com/'}])
    assert.ok(sourceRead(tool,args,true).error);
  assert.ok(sourceRead('terminal',{slug:'workshop-1'},true).error);
  const args={slug:'sources/workshop-4.md',view:'markdown',pdfPage:2,throughPage:6};
  const read=sourceRead(tool,args,true);
  assert.equal(read.startsOnPdfPage,2);
  assert.match(read.content,/Page 2\nThe Indigo/);
  assert.match(read.content,/Page 6\nThe Sienna/);
  assert.doesNotMatch(read.content,/Violet|Review item|Page 1|Page 7/);
  assert.match(read.review,/flagged/);
});

test('reversing a pair keeps the grade attached to the right answer',()=>{
  const record={A:[1,1,1,0,1],B:[1,0,0,1,1],winner:'A',reason:'The missing unit matters.'};
  const a=judgeInput('essayMinimal','old','new');
  const b=judgeInput('essayMinimal','old','new',true);
  assert.equal(JSON.parse(a.messages[1].content).A,JSON.parse(b.messages[1].content).B);
  assert.notEqual(a.newFirst,b.newFirst);
  for(const [newFirst,expected] of [[true,'after'],[false,'before']]){
    const parsed=parseReview(JSON.stringify(record),newFirst);
    assert.equal(parsed.winner,expected);
    assert.deepEqual(parsed[expected],record.A);
    for (const change of [{A:[1,1]},{B:[1,2,1,1,1]},{winner:'after'},{reason:''}])
      assert.throws(()=>parseReview(JSON.stringify({...record,...change}),newFirst));
  }
});

test('the writer and the reviewer see the same origin for a highlight',()=>{
  const source=id=>JSON.parse(judgeInput(id,'first','second').messages[1].content).selectionSource;
  assert.match(tutorMessages(fixture,cases.readAssumed).at(-1).content,/from the PDF/);
  assert.equal(source('readAssumed'),'PDF excerpt');
  assert.match(tutorMessages(fixture,cases.linkedHighlight).at(-1).content,/earlier assistant response/);
  assert.equal(source('linkedHighlight'),'earlier assistant reply');
  assert.equal(source('casualLead'),undefined);
});

test('only completed, paired, same-setting replays can be summarized',()=>{
  const id='essayMinimal',ids=[id],question=cases[id].question;
  const sample={id,question,answer:'original',model:'writer',input:180,visible:24,elapsedMs:240,
    usage:{prompt_tokens:200,prompt_tokens_details:{cached_tokens:130},completion_tokens:25}};
  const file=path.join(root,'first.json');
  const data={key:'fixture',model:'writer',effort:'normal',variant:'full',count:1,cases:ids,results:{}};
  const save=r=>writeFileSync(file,JSON.stringify({...data,results:r}));
  save({});
  assert.throws(()=>loadAnswers(file));
  save({[id+'.1']:sample});
  const before=loadAnswers(file);
  assert.throws(()=>loadAnswers(file+','+file));
  const updated={...before[id],answer:'revision'};
  const after={[id]:updated};
  assert.throws(()=>reviewQueue(before,{[id]:{...updated,effort:'different'}},ids,false));
  const judge=flip=>{
    const queue=reviewQueue(before,after,ids,flip);
    return {model:'judge',effort:'medium',includeLocations:true,key:reviewKey('judge','medium',queue),ids,dimensions,
      results:{[id]:{newFirst:queue[0].newFirst,before:[1,1,1,0,1],after:[1,1,1,1,1],winner:'after'}}};
  };
  const a=judge(false),b=judge(true);
  const report=summarizeTutors(before,after,a,b);
  assert.equal(report.all.after.all,1);
  assert.equal(report.essays.before.passes.bridge,0);
  assert.equal(report.all.before.uncached.mean,70);
  assert.equal(report.orderCheck.identical,1);
  assert.doesNotMatch(JSON.stringify(report),/original|revision/);
  assert.throws(()=>summarizeTutors(before,after,a,a),/reversed/);
  assert.throws(()=>summarizeTutors(after,before,a),/does not match/);
});
