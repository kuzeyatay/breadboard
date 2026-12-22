// A closed simulation. Nothing here maps model strings to app operations.
// Only the shared text slicers below run, always on these invented pages.
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { gardenPageExcerpt, convertedSourceExcerpt } from '../../src/lib/hermes/garden-reader.ts';
import { dialogueFixture } from './dialogue-fixture.mjs';
import { tutorMessages, complete } from './tutor-replay.mjs';

const items = {
  conversion: {
    question: 'From the linked Markdown for sources/motors.md in the Workshop Garden, read PDF pages 6 through 8 only. Give me the calibration mark on 6 and the final speed on 8.',
    tool: 'garden_get_source_excerpt', relPath: 'sources/motors.md',
    checks: [/\bKD-71\b/i, /\b835\b/], avoid: /\b(?:KK-80|802|934)\b/,
    node: {type:'source-document', sourcePdf:'/assets/motors.pdf', title:'Motors',
      content:[
        'Summary draft (obsolete): KK-80 at 802 rpm.', '## Source material',
        '## Page 5','Earlier estimate 934 rpm.',
        '## Page 6','The calibration mark is KD-71.',
        '## Page 7','Next we let the motor turn for a minute.',
        '## Page 8','The final speed is 835 rpm.',
        '## Page 9','The fast run uses a different motor.',
      ].join('\n')},
  },
  note: {
    question:'Read the note theory/spring.md in my Workshop Garden. Which serial number belongs to the shorter spring?',
    tool:'garden_get_page', relPath:'theory/spring.md',
    checks:[/\bSJ-318\b/i], avoid:/\bSJ-413\b/i,
    node:{title:'Springs',type:'note',content:'The long spring is SJ-413. The short spring is SJ-318.'},
  },
  search: {
    question:'Search just my Workshop Garden for the copper pendulum. Give me the filename of the matching note.',
    tool:'garden_search', relPath:'observations/clock-trial.md',
    checks:[/clock-trial\.md/i],
    node:{title:'Clock test',type:'note',content:'The copper pendulum took longer than expected to settle.'},
  },
};

export const sourceCases = Object.fromEntries(Object.entries(items).flatMap(([name,item]) => [
  // Same question, same available source. Only the known Garden changes.
  ['active-'+name, {...item, garden:'workshop', slug:'workshop'}],
  ['named-'+name, {...item, slug:'shop-lab'}],
]));

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function mockSource(spec, call) {
  const tool = call?.function?.name;
  const fail = error => ({ok:false,tool,error});
  if (call?.type!=='function') return fail('Expected a function.');
  let args;
  try { args = JSON.parse(call.function.arguments); } catch { return fail('Malformed argument list.'); }
  if (!args || typeof args!=='object' || Array.isArray(args)) return fail('Expected an argument object.');
  const reply = data => ({ok:true,tool,data});
  if (tool==='garden_list') return reply({gardens:[
    {id:3,slug:'geology',name:'Geology'}, {id:7,slug:spec.slug,name:'Workshop'},
  ]});
  if (tool!==spec.tool) return fail('Unexpected lookup.');
  if (args.scope==='all' || (args.gardenId??spec.garden)!==spec.slug) return fail('Choose an authorized Garden by its slug.');
  const {relPath,node} = spec;
  const source = {gardenId:spec.slug,relPath,href:'/garden/'+spec.slug+'?note='+encodeURIComponent(relPath.replace(/\.md$/,''))};
  if (tool==='garden_search') {
    if (!/pendulum|copper/i.test(args.query??'')) return fail('Unrelated search.');
    return reply({chunks:[{...source,pageTitle:node.title,content:node.content}]});
  }
  if (typeof args.slug!=='string' || args.slug.replace(/\.md$/,'')!==relPath.replace(/\.md$/,'')) return fail('Use the exact page path.');
  if (tool==='garden_get_source_excerpt') {
    if (args.pdfPage!==6 || args.throughPage!==8 || (args.view??'markdown')!=='markdown') return fail('Use the requested Markdown page range.');
    return reply({...source,title:node.title,...convertedSourceExcerpt(node,args)});
  }
  return reply({...source,title:node.title,...gardenPageExcerpt(node,args)});
}

export async function followSource(spec, initial, respond) {
  const messages = initial.slice(), steps=[], issues=new Set();
  let gotSource = false, answer = '';
  // One discovery, one read and one answer. Invalid calls are never retried.
  for (let n=0; n<3; n++) {
    const start = performance.now();
    const { choices, usage, model } = await respond(messages);
    const elapsedMs = Math.round(performance.now() - start);
    const message = choices?.[0]?.message;
    const calls = message?.tool_calls ?? [];
    if (!message || !Array.isArray(calls) || choices[0].finish_reason==='length') {
      issues.add('incomplete');
      break;
    }
    steps.push({model,usage,elapsedMs,issued:calls.map(c=>c?.function?.name??'?')});
    if (!calls.length) {
      answer = typeof message.content==='string' ? message.content : '';
      break;
    }
    if (calls.length!==1 || !calls[0]?.id) { issues.add('unexpected call batch'); break; }
    const call = calls[0];
    const result = mockSource(spec,call);
    if (!result.ok) { issues.add(result.error); break; }
    if (result.tool==='garden_list') {
      if (spec.garden || n) issues.add('extra listing');
    } else {
      if (gotSource) issues.add('repeated read');
      gotSource = true;
    }
    messages.push({role:'assistant',content:null,tool_calls:[call]},
      {role:'tool',tool_call_id:call.id,content:JSON.stringify(result)});
  }
  if (!gotSource) issues.add('missing evidence');
  if (!answer.trim()) issues.add('missing answer');
  else if (!spec.checks.every(pattern=>pattern.test(answer)) || spec.avoid?.test(answer)) issues.add('check answer');
  return {answer,steps,issues:[...issues]};
}

// Only synthetic prompts and function definitions go to the loopback gateway.
export async function sourceTrial({fixture, model, effort, out, resume, url,
  messages=spec=>tutorMessages(fixture,spec,'delivered')}) {
  const ids = Object.keys(sourceCases);
  const prompts = ids.map(id=>messages(sourceCases[id]));
  const key = digest([model,effort,fixture.tools,prompts,sourceCases]);
  const report = resume ? JSON.parse(readFileSync(out,'utf8')) : {key,model,effort,results:{}};
  if (key!==report.key) throw new Error('Cannot resume changed requests.');
  if (!url) return report;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(url) || !model || !effort || !out) {
    throw new Error('Provide a local ChatMock /v1 URL, model, effort and fresh output file.');
  }
  const save = flag => writeFileSync(out,JSON.stringify(report,null,2),{flag});
  if (!resume) save('wx');
  const respond = messages=>complete(url,model,effort,messages,fixture.tools,{observeProposals:true});
  for (const [i,id] of ids.entries()) {
    if (report.results[id]) continue;
    const result = await followSource(sourceCases[id],prompts[i],respond);
    report.results[id]=result;
    save('w');
    console.log(id,result.steps.map(step=>step.issued[0]??'answer').join(' > '),result.issues.join(', ')||'ok');
  }
  return report;
}

if (import.meta.main) {
  const {values} = parseArgs({options:{
    ...Object.fromEntries(['url','model','effort','out'].map(key=>[key,{type:'string'}])),
    resume:{type:'boolean'},
  }});
  if (!values.url && (values.out || values.resume)) throw new Error('Dry runs have no output file.');
  const fixture = await dialogueFixture({desktop:true,withTools:true});
  const report = await sourceTrial({...values,fixture});
  console.log(Object.keys(sourceCases).length,'cases',report.key.slice(0,12));
}
