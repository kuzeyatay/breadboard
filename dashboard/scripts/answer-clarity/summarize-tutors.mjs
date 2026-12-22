// Offline only. Check the actual answer pairs and review order before
// combining any scores. Never include a question, answer or note in a report.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { dimensions, loadAnswers, reviewKey, reviewQueue } from './tutor-review.mjs';
import { examCases } from './exam-cases.mjs';
import { leadUpCases } from './lead-up-cases.mjs';
import { continuityCases } from './continuity-cases.mjs';
import { independentCases } from './independent-cases.mjs';
import { readingCases } from './reading-cases.mjs';
import { applicationCases } from './application-cases.mjs';
import { assumptionCases } from './assumption-cases.mjs';
import { behaviorCases, behaviorFamilies } from './behavior-cases.mjs';
import { challengeCases } from './challenge-cases.mjs';
import { notationCases } from './notation-cases.mjs';
import { appliedCases } from './applied-cases.mjs';
import { deliveryCases } from './delivery-cases.mjs';
import { rangeCases } from './range-cases.mjs';
import { generalizationCases } from './generalization-cases.mjs';
import { catalogCases } from './catalog-cases.mjs';
import { contextShiftCases } from './context-shift-cases.mjs';
import { firstTurnCases } from './first-turn-cases.mjs';
import { contrastCases } from './contrast-cases.mjs';
import { reuseCases } from './reuse-cases.mjs';

function assertReview(before, after, review) {
  const { ids, results, model, effort }=review;
  const valid = x => Array.isArray(x) && x.length===dimensions.length && x.every(n=>n===0||n===1);
  if (!model || !effort || !Array.isArray(ids) || !ids.length || ids.length!==Object.keys(results??{}).length
      || JSON.stringify(review.dimensions)!==JSON.stringify(dimensions)
      || ids.some(id=>!valid(results[id]?.before) || !valid(results[id]?.after)
        || !['before','after','tie'].includes(results[id].winner)))
    throw new Error('Review is incomplete or invalid');
  // Older reviews had the same pages without their fixture URLs. Rebuild
  // their original input for validation. Never mix versions within a pair.
  for (const flip of [false,true]) {
    const queue=reviewQueue(before,after,ids,flip,review.includeLocations===true);
    if(review.key===reviewKey(model,effort,queue) &&
      queue.every(({id,newFirst})=>results[id].newFirst===newFirst)) return;
  }
  throw new Error('Review does not match these replies or presentation order');
}

function distribution(values) {
  if (!values.every(x=>Number.isFinite(x) && x>=0)) return null;
  values.sort((a,b)=>a-b);
  const mean=values.reduce((n,x)=>n+x,0)/values.length;
  return {mean:+mean.toFixed(1), median:values[Math.floor(values.length/2)], p90:values[Math.floor(values.length*.9)]};
}

function arm(rows,scores) {
  const cached=r=>r.usage?.prompt_tokens_details?.cached_tokens;
  return {
    passes:Object.fromEntries(dimensions.map((name,i)=>[name,scores.filter(s=>s[i]).length])),
    all:scores.filter(s=>s.every(Boolean)).length,
    input:distribution(rows.map(r=>r.input)),
    visible:distribution(rows.map(r=>r.visible)),
    elapsedMs:distribution(rows.map(r=>r.elapsedMs)),
    prompt:distribution(rows.map(r=>r.usage?.prompt_tokens)),
    cached:distribution(rows.map(cached)),
    uncached:distribution(rows.map(r=>r.usage?.prompt_tokens-cached(r))),
    completion:distribution(rows.map(r=>r.usage?.completion_tokens)),
  };
}

function summarize(ids, before, after, review) {
  const scores=ids.map(id=>review.results[id]);
  return {
    count:ids.length,
    preferences:Object.fromEntries(['after','tie','before'].map(w=>[w,scores.filter(s=>s.winner===w).length])),
    before:arm(ids.map(id=>before[id]),scores.map(s=>s.before)),
    after:arm(ids.map(id=>after[id]),scores.map(s=>s.after)),
  };
}

// Do not reward consistency alone. Three consistently wrong replies fail
// the whole group. Changing a fact must lead to the right new result.
export function summarizeFamilies(results) {
  const complete=Object.values(behaviorFamilies).filter(group=>
    [group.Plain,group.Indirect,group.Casual,group.Update].every(id=>results[id]));
  if (!complete.length) return undefined;
  const arm=side=>{
    const pass=id=>results[id][side].every(Boolean);
    const paraphrases=g=>pass(g.Plain)&&pass(g.Indirect)&&pass(g.Casual);
    const update=g=>pass(g.Casual)&&pass(g.Update);
    return {
      paraphrases:complete.filter(paraphrases).length,
      update:complete.filter(update).length,
      all:complete.filter(g=>paraphrases(g)&&pass(g.Update)).length,
    };
  };
  return {groups:complete.length,before:arm('before'),after:arm('after')};
}

export function summarizeTutors(before, after, review, reverse) {
  assertReview(before,after,review);
  const { ids }=review;
  const unique=(rows,key)=>[...new Set(ids.map(id=>rows[id][key]))];
  if(unique(after,'model').length!==1 || unique(after,'effort').length!==1) throw new Error('Mixed writer settings');
  const meta={
    writer:after[ids[0]].model, effort:after[ids[0]].effort,
    before:unique(before,'variant'),after:unique(after,'variant'),
    reviewer:review.model,reviewEffort:review.effort,
  };
  const result={meta};
  const families=summarizeFamilies(review.results);
  if (families) result.families=families;
  for (const [label,select] of Object.entries({
    all:()=>true, development:id=>![examCases,leadUpCases,continuityCases,independentCases,readingCases,applicationCases,assumptionCases,behaviorCases,rangeCases,deliveryCases,contextShiftCases,challengeCases,notationCases,appliedCases,generalizationCases,catalogCases,firstTurnCases,contrastCases,reuseCases].some(set=>Object.hasOwn(set,id)),
    exam:id=>Object.hasOwn(examCases,id), leadUps:id=>Object.hasOwn(leadUpCases,id),
    memory:id=>Object.hasOwn(continuityCases,id),
    independent:id=>Object.hasOwn(independentCases,id),
    reading:id=>Object.hasOwn(readingCases,id),
    application:id=>Object.hasOwn(applicationCases,id),
    assumptions:id=>Object.hasOwn(assumptionCases,id),
    behavior:id=>Object.hasOwn(behaviorCases,id),
    challenge:id=>Object.hasOwn(challengeCases,id),
    notation:id=>Object.hasOwn(notationCases,id),
    applied:id=>Object.hasOwn(appliedCases,id),
    generalization:id=>Object.hasOwn(generalizationCases,id),
    catalog:id=>Object.hasOwn(catalogCases,id),
    first:id=>Object.hasOwn(firstTurnCases,id),
    contrast:id=>Object.hasOwn(contrastCases,id),
    reuse:id=>Object.hasOwn(reuseCases,id),
    curve:id=>!!(firstTurnCases[id]??contrastCases[id]??reuseCases[id])?.graph,
    restraint:id=>!!(firstTurnCases[id]??contrastCases[id]??reuseCases[id])?.avoid,
    range:id=>Object.hasOwn(rangeCases,id),
    delivery:id=>Object.hasOwn(deliveryCases,id),
    shifts:id=>Object.hasOwn(contextShiftCases,id),
    essays:id=>id.startsWith('essay')||id.startsWith('visitEssay'), afterFirst:id=>review.results[id].newFirst, beforeFirst:id=>!review.results[id].newFirst,
  })) {
    const selected=ids.filter(select);
    if (selected.length) result[label]=summarize(selected,before,after,review);
  }
  if (reverse) {
    assertReview(before,after,reverse);
    if (review.model!==reverse.model || review.effort!==reverse.effort ||
        reverse.ids.some(id=>!review.results[id] || review.results[id].newFirst===reverse.results[id].newFirst))
      throw new Error('Expected the same reviewer and reversed presentation order');
    const pairs=reverse.ids.map(id=>[review.results[id].winner,reverse.results[id].winner]);
    result.orderCheck={
      initial:summarize(reverse.ids,before,after,review),
      reversed:summarize(reverse.ids,before,after,reverse),
      identical:pairs.filter(([a,b])=>a===b).length,
      opposite:pairs.filter(([a,b])=>a!==b && a!=='tie' && b!=='tie').length,
    };
  }
  return result;
}

if (import.meta.main) {
  const {values:f}=parseArgs({options:Object.fromEntries(['before','after','review','reverse'].map(k=>[k,{type:'string'}]))});
  const read=file=>JSON.parse(readFileSync(file,'utf8'));
  console.log(JSON.stringify(summarizeTutors(loadAnswers(f.before),loadAnswers(f.after),read(f.review),
    f.reverse && read(f.reverse)),null,2));
}
