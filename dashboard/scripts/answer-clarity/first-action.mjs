// Dry run by default. Observe proposed function calls through ChatMock's
// loopback endpoint. No tool runner, dispatch or real user data is attached.
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { getEncoding } from 'js-tiktoken';
import { dialogueFixture } from './dialogue-fixture.mjs';
import { tutorMessages, complete, pairedQueue } from './tutor-replay.mjs';
import { actionCases, assessAction } from './first-action-cases.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function actionSummary(report) {
  const groups={};
  for (const result of Object.values(report.results)) {
    const spec=actionCases[result.id];
    const key=spec.via.length?'lookup':spec.plot?'plot':'direct';
    const group=groups[key]??={observed:0,clean:0,proposals:0};
    group.observed++;
    if (!result.issues.length) group.clean++;
    group.proposals+=result.issued.length;
  }
  return groups;
}

// One immutable list of requests per variant. Test code may supply a
// frozen earlier request when the live source has changed since baseline.
export function actionTrial({fixture, model, effort, ids, count=1, out, resume, name='delivered',
  messages=spec=>tutorMessages(fixture,spec,'delivered')}) {
  if (!ids.length || new Set(ids).size!==ids.length || ids.some(id=>!Object.hasOwn(actionCases,id))
      || ![1,2,3].includes(count)) throw new Error('Choose unique cases and one to three repeats');
  const tools=fixture.tools;
  const requests=ids.map(id=>[id,messages(actionCases[id],id)]);
  const key=hash([model,effort,name,count,tools,requests]);
  const report=resume?JSON.parse(readFileSync(out,'utf8')):{model,effort,key,variant:name,count,cases:ids,results:{}};
  if (key!==report.key) throw new Error('Cannot resume changed requests.');
  const save=flag=>writeFileSync(out,JSON.stringify(report,null,2),{flag});
  if (out && !resume) save('wx');
  return {requests,report,save,tools};
}

export async function observeActions(trials,{url,limit}) {
  const {cases:ids,count}=trials[0].report;
  const pending=pairedQueue(trials,ids,count);
  const enc=getEncoding('o200k_base');
  let attempted=0;
  for (const {id,slot,messages,trial:{report,save,tools}} of pending) {
    if (limit && attempted>=limit) break;
    const start=performance.now();
    const result=await complete(url,report.model,report.effort,messages,tools,{observeProposals:true});
    const elapsedMs=Math.round(performance.now()-start);
    const choice=result.choices?.[0];
    const {issued,issues}=assessAction(actionCases[id],choice,tools);
    const answer=choice?.message?.content??'';
    const visible=enc.encode(answer).length;
    report.results[slot]={id,model:result.model,request:hash(messages),issued,issues,visible,elapsedMs,usage:result.usage,answer};
    save('w');
    attempted++;
    console.log(report.variant,slot,issued.join('+')||'direct',issues.join(', ')||'ok');
  }
  for (const t of trials) console.log(t.report.variant,JSON.stringify(actionSummary(t.report)));
}

if (import.meta.main) {
  const {values:f,positionals}=parseArgs({allowPositionals:true,options:{
    ...Object.fromEntries(['url','model','effort','repeat','out'].map(key=>[key,{type:'string'}])),
    resume:{type:'boolean'},
  }});
  if (f.url && (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(f.url) || !f.model || !f.effort || !f.out))
    throw new Error('Provide a loopback ChatMock /v1 URL, model, effort and fresh output file');
  if (!f.url && (f.out || f.resume)) throw new Error('Dry runs have no output file');
  const fixture=await dialogueFixture({desktop:true,withTools:true});
  const trial=actionTrial({...f,fixture,count:Number(f.repeat??1),ids:positionals.length?positionals:Object.keys(actionCases)});
  if (f.url) await observeActions([trial],{url:f.url});
  else console.log('dry run',trial.requests.length,'requests',fixture.tools.length,'schemas',trial.report.key.slice(0,12));
}
