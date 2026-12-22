// These checks grade a representation, never the whole answer. A matching
// curve cannot establish that an explanation is correct or understandable.
// Review other representations, units and transformed coordinates by hand.
import { readFileSync } from 'node:fs';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { MAX_CHAT_PLOTS, plotFence, readChatPlot } from '../../src/lib/chat-plot.ts';
import { chatPlotSvg } from '../../src/lib/chat-plot-svg.ts';
import { firstTurnCases } from './first-turn-cases.mjs';
import { contrastCases } from './contrast-cases.mjs';
import { reuseCases } from './reuse-cases.mjs';

const allCases = {...firstTurnCases,...contrastCases,...reuseCases};

const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) &&
  Math.abs(a-b) <= Math.max(1e-7, Math.abs(b)*1e-5);
const post = t => Math.max(0,t);

// The independent reference functions use the givens in the question.
// They never run the answer's expression or ask the writer for coordinates.
// The window requires enough of the relation to check the claim, so that a
// single matching point or an arbitrarily short interval cannot pass.
const references = {
  switch: { time:'min', window:[0,1], primary:[t=>-12*Math.expm1(-post(t)/2)], extra:[()=>12,t=>6*post(t)] },
  active: { time:'s', window:[0,1e-6], primary:[t=>18+4*post(t)], extra:[()=>18] },
  direction: { window:[2,4], domain:[1,16], primary:[x=>30*Math.sqrt(x)] },
  meet: { window:[7,9], domain:[0,Infinity], primary:[x=>24+2*x,x=>5*x] },
  mixed: { time:'min', window:[0,2], primary:[t=>-12*Math.expm1(-post(t)/4)], extra:[()=>12,t=>3*post(t)] },
  cool: { time:'min', window:[0,Math.LN2/0.2], primary:[t=>20+48/Math.exp(t/5)], extra:[()=>20] },
  release: { time:'s', window:[0,0.25], primary:[t=>-2.5*Math.expm1(-2*post(t))], extra:[()=>2.5,t=>5*post(t)] },
  driven: { time:'min', window:[0,1e-6], primary:[t=>30+12*post(t)], extra:[()=>30] },
  balance: { window:[25,35], domain:[0,60], primary:[p=>1800-2*(p-30)**2] },
  trolley: { time:'s', window:[0,4], domain:[0,4], primary:[t=>7-1.5*(t-2)**2] },
  strip: { window:[6,12], domain:[0,18], primary:[w=>162-2*(w-9)**2] },
  shade: { time:'h', window:[0,3], domain:[0,Infinity], primary:[t=>80-64*Math.exp(-Math.LN2*t)], extra:[()=>80] },
  recorder: { time:'s', window:[0,1e-6], primary:[t=>7+2*post(t)], extra:[()=>7] },
  recorderFull: { time:'s', window:[0,6], domain:[0,6], primary:[t=>7+2*t] },
  tariff: { window:[0,10], domain:[0,Infinity], primary:[d=>8+2*d] },
  panel: { time:'s', window:[0,4], domain:[0,4], primary:[t=>15-(t-2)**2], extra:[()=>15] },
  poster: { window:[1,8], domain:[0,9], primary:[w=>81-4*(w-4.5)**2] },
  packets: { window:[0,12], domain:[0,12], primary:[x=>2400/(x+4)] },
  film: { time:'min', window:[0,6], domain:[0,Infinity], primary:[t=>90-80*Math.exp(-Math.LN2*t/3)], extra:[()=>90] },
  booths: { window:[0,10], domain:[0,10], primary:[n=>14+2*n,n=>2+5*n] },
  wheel: { time:'s', window:[0,8], domain:[0,8], primary:[t=>6+4*Math.cos(Math.PI*t/4)], extra:[()=>6] },
  beacon: { time:'s', window:[0,10], domain:[0,10], primary:[t=>Math.hypot(9,2*t)], extra:[t=>2*t,()=>9] },
  tint: { window:[0,6], domain:[0,6], primary:[x=>64-(2*x-8)**2] },
};

function timeScale(unit, label) {
  if (!unit) return 1;
  const units = {ms:0.001,s:1,min:60,h:3600};
  const shown = [
    [/\b(?:ms|milliseconds?)\b/i,'ms'], [/\b(?:s|seconds?|secs?)\b/i,'s'],
    [/\b(?:min|minutes?|mins)\b/i,'min'], [/\b(?:h|hrs?|hours?)\b/i,'h'],
  ].filter(([pattern])=>pattern.test(label));
  return shown.length===1 ? units[shown[0][1]] / units[unit] : NaN;
}

// Check the polyline the user actually sees for the underdetermined case.
// Infinitely many functions fit the anchors. Do not prescribe the second.
function showsAlternatives({min,max,lines,before}) {
  if (min>0 || max<2 || lines.length<2) return false;
  const value = (line,x) => {
    if (before && x < before.until) return before.level;
    const start = before?.until ?? min;
    const i = (x-start)/(max-start)*(line.samples.length-1);
    const a = Math.floor(i), b = Math.ceil(i);
    return line.samples[a]+(i-a)*(line.samples[b]-line.samples[a]);
  };
  return lines.every(line=> Math.abs(value(line,0)-3)<0.002 && Math.abs(value(line,2)-7)<0.002)
    && lines.some(line=>[0,0.5,1,1.5,2].every(x=>near(value(line,x),3+2*x)))
    && lines.some(line=>[0.5,1,1.5].some(x=>Math.abs(value(line,x)-(3+2*x))>0.05));
}

export function checkCurve(key, plot, reference=references[key]) {
  if (key==='missing') return showsAlternatives(plot);
  if (!reference) throw new Error('Missing independent reference for '+key);
  // A normalized rate and temperature difference coincide. Only credit
  // that alternative if the vertical axis says it is a fraction.
  if (key==='cool' && /\b(?:fraction|normali[sz]ed|relative)\b/i.test(plot.yLabel)) {
    reference = { ...reference, primary:[t=>1/Math.exp(t/5)], extra:[()=>0.5,()=>1] };
  }
  if (key==='shade') {
    // Either quantity can tell the story. With both present, require
    // each legend entry to follow the law of its own quantity.
    const gap = /\b(?:gap|remaining difference|distance (?:left|to))\b/i;
    const remaining = t=>64*Math.exp(-Math.LN2*t);
    const amount = reference.primary[0];
    const labels = plot.lines.map(line=>line.name);
    const mixed = labels.some(label=>gap.test(label)) && labels.some(label=>/\b(?:reading|shade|level)\b/i.test(label) && !gap.test(label));
    if (mixed) {
      const byName = plot.lines.map(line=>gap.test(line.name) ? remaining :
        /\b(?:reading|shade|level)\b/i.test(line.name) ? amount : undefined);
      reference = { ...reference, primary:[amount,remaining], byName };
    } else if (gap.test(plot.yLabel)) {
      reference = { ...reference, primary:[remaining], extra:[()=>0] };
    }
  }
  const {min,max,lines,at,xLabel,before} = plot;
  const {window,primary,extra=[],domain=[-Infinity,Infinity],time} = reference;
  const scale = timeScale(time,xLabel);
  if (!(scale>0) || min*scale>window[0]+1e-10 || max*scale<window[1]-1e-10 ||
      min*scale<domain[0]-1e-10 || max*scale>domain[1]+1e-10) return false;
  const matches = (line,expected) => {
    if (at!==undefined && !near(line.mark,expected(at*scale))) return false;
    const start = before?.until ?? min;
    if (before) for (let i=0; i<256; i++) {
      if (!near(before.level,expected((min+(start-min)*i/256)*scale))) return false;
    }
    return line.samples.every((y,i,ys) => near(y,expected((start+(max-start)*i/(ys.length-1))*scale)));
  };
  return (!reference.byName || lines.every((line,i)=>!reference.byName[i] || matches(line,reference.byName[i]))) &&
    primary.every(f=>lines.some(line=>matches(line,f))) &&
    lines.every(line=>[...primary,...extra].some(f=>matches(line,f)));
}

function plotsIn(answer) {
  if (!answer.includes('bb-plot')) return [];
  return fromMarkdown(answer).children.map(node=>plotFence(node,answer))
    .filter(block=>block!==undefined).slice(0,MAX_CHAT_PLOTS)
    .map(block=>chatPlotSvg(block) ? readChatPlot(block) : null);
}

// Tell a blinded reader which fences actually render. This depends only
// on the answer and the production renderer, never the expected curve.
export function plotRendering(answer) {
  if (!answer.includes('bb-plot')) return;
  return plotsIn(answer).map(plot => plot ? 'rendered' : 'no graph');
}

// Flag a mismatch for a human to check, including equivalent alternative
// units. A matching number does not imply that the axis label is right.
const axisUnits = {
  switch: /\b(?:L|lit[er]+s?)\b/i,
  active: /°\s*C|Celsius/i,
  direction: /\b(?:hour|hrs?|h)\b/i,
  mixed: /\b(?:L|lit[er]+s?)\b/i,
  cool: /°\s*C|Celsius|fraction|normali[sz]ed|relative/i,
  release: /m\s*(?:\/\s*s|[· ]s[−⁻-]1)|met(?:re|er)s? per second/i,
  driven: /\b(?:L|lit[er]+s?)\b/i,
  trolley: /(?:\bm\b|\bmet(?:re|er)s?\b)(?!\s*\/)/i,
  strip: /\bm(?:²|\^?2)|square met(?:re|er)s?/i,
  recorder: /\b(?:mL|millilit(?:re|er)s?)\b/i,
  recorderFull: /\b(?:mL|millilit(?:re|er)s?)\b/i,
  tariff: /€|\beur(?:os?)?\b/i,
  panel: /\bmarks?\b/i,
  poster: /\bcm(?:²|\^?2)|square centimet(?:er|re)s?/i,
  packets: /\b(?:ms|milliseconds?)\b/i,
  film: /\bcd\s*(?:\/|\s)|candela/i,
  booths: /\btokens?\b/i,
  wheel: /\bcm\b|\bcentimet(?:re|er)s?\b/i,
  beacon: /\bm\b|\bmet(?:re|er)s?\b/i,
  tint: /\bunits?\b/i,
};

export function checkFirstTurn(spec, answer, reference) {
  const plots = plotsIn(answer);
  const other = /<svg\b|!\[[^\]]*\]\(|```(?:mermaid|breadboard-visual|image-results)\b|[│┌┐┘─┼├┤┴┬]{2,}/i.test(answer);
  const display = /\$\$|\\\[|\\begin\{(?:align|equation)/.test(answer);
  const graph = plots.some(p=>!p) ? 'invalid'
    : !spec.graph ? (plots.length || other ? 'review-extra' : 'none')
    : !plots.length ? (other ? 'review-alternative' : 'missing')
    : plots.length!==1 || other ? 'review-multiple'
    : checkCurve(spec.graph,plots[0],reference) ? 'matched' : 'review-values';
  const flags = [];
  if (spec.exact && answer.trim()!==spec.exact) flags.push('wrong-exact-answer');
  if (spec.avoid && (plots.length || other || answer.includes('bb-plot'))) flags.push('unexpected-visual');
  if (spec.avoid==='solution' && /^(?:\s*#{1,4}\s*|\s*\*\*)(?:bonus|extra|solution|hint|answer)\b/im.test(answer)) flags.push('inspect-extras');
  if (spec.avoid==='lecture' && display) flags.push('unexpected-display-math');
  if ((spec.graph && graph!=='matched') || graph==='invalid') flags.push('graph-'+graph);
  const units = reference?.axis ?? axisUnits[spec.graph];
  if (units && plots.some(p=>p && !units.test(p.yLabel))) flags.push('inspect-vertical-units');
  if (spec.graph && !display) flags.push('inspect-working');
  return {graph, figures:plots.length, flags};
}

export function reportFirstTurns(report, cases=allCases, references={}) {
  let graphs = 0;
  const rows = Object.entries(report.results).map(([id,row])=>{
    const spec = cases[row.id];
    if (!spec) throw new Error('Unexpected question '+row.id);
    if (spec.graph) graphs++;
    return {id, ...checkFirstTurn(spec,row.answer,references[spec.graph])};
  });
  return {total:rows.length, graphs,
    matched:rows.filter(r=>r.graph==='matched').length, inspect:rows.filter(r=>r.flags.length||r.graph==='review-extra')};
}

if (import.meta.main) {
  if (process.argv.length===2) throw new Error('Supply tutor-replay JSON reports.');
  for (const path of process.argv.slice(2)) {
    const report = JSON.parse(readFileSync(path,'utf8'));
    console.log(JSON.stringify({variant:report.variant,...reportFirstTurns(report)},null,2));
  }
}
