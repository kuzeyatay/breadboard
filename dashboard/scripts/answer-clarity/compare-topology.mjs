// Compare an earlier, trusted checkout of the graph reader to this one.
// No graph, query, page name, chat text or evidence is written to the report.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readThoughtTopology } from '../../src/lib/thought-topology/storage.ts';
import { queryThoughtTopologyGraph } from '../../src/lib/hermes/thought-topology-graph.ts';

function* graphQueries(map, count) {
  const pages = map.nodes.filter(page => page.relPath);
  const known = map.edges[0];
  const byId = new Map(pages.map(page => [page.id, page]));
  const chatKey = page => page.relPath.replace(/\.md$/i,'').toLocaleLowerCase();
  const link = (a,b) => a && b && { left:chatKey(a), right:chatKey(b), conversations:3, question:'Sample question' };
  const existing = known && link(byId.get(known.source), byId.get(known.target));
  for (let i=0; i<count && pages.length; i++) {
    const page = pages[Math.floor((i+.5)*pages.length/count)];
    const other = pages[(i*163+pages.length-1)%pages.length];
    const start = page.relPath;
    const chatLinks = [existing,link(page,other),link(other,page)].filter(Boolean);
    switch(i%12) {
      case 0: case 4: case 8: yield ['nearby',{start,depth:1,limit:6,includeHierarchy:false}]; break;
      case 1: case 5: yield ['cited',{start,depth:1,limit:6,includeHierarchy:false,chatLinks}]; break;
      case 2: yield ['walk',{start:page.slug,depth:2,limit:24,minWeight:.25}]; break;
      case 3: yield ['walk',{start:page.id,depth:3,limit:35,follow:'in',chatLinks}]; break;
      case 6: yield ['walk',{start,depth:2,limit:16,follow:'out',relationTypes:['semantic-affinity']}]; break;
      case 7: yield ['walk',{start:page.title,depth:1,includeHierarchy:false,limit:2,relationTypes:['depends-on','related','extends']}]; break;
      case 9: yield ['path',{start,target:other.relPath,follow:i%24===9?'out':'in'}]; break;
      case 10: yield ['path',{start:page.id,target:other.id,includeHierarchy:i%24===10,chatLinks:i%24===10?chatLinks:[]}]; break;
      default: yield ['resolution',{start:i%24===11?'!? synthetic missing page ?!':page.id,depth:0,chatLinks}];
    }
  }
}

function measure(query,map,options) {
  const start = performance.now();
  const answer = query(map,options);
  const elapsed = performance.now()-start;
  return {elapsed, body:JSON.stringify(answer)};
}

export function compareMap(map, baseline, count=36) {
  let index=0;
  const times = {};
  for (const [type,options] of graphQueries(map,count)) {
    const readers = [baseline,queryThoughtTopologyGraph];
    if (index%2) readers.reverse();
    const pair = readers.map(query => measure(query,map,options));
    if (index%2) pair.reverse();
    const [before,after] = pair;
    if (before.body!==after.body) throw Error('Graph result differed in '+type+' query '+index);
    (times[type]??=[]).push([before.elapsed,after.elapsed]);
    index++;
  }
  if (!index) throw Error('Map contains no queryable pages');
  const median = entries => {
    const sorted = entries.sort((a,b)=>a-b);
    const mid = Math.floor(sorted.length/2);
    return +((sorted[mid]+sorted[sorted.length-mid-1])/2).toFixed(2);
  };
  return {nodes:map.nodes.length,edges:map.edges.length,compared:index,
    medianMs:Object.fromEntries(Object.entries(times).map(([type,rows])=>[type,{
      count:rows.length,before:median(rows.map(r=>r[0])),after:median(rows.map(r=>r[1])),
    }]))};
}

// Random walks exercise ties, cycles, duplicate aliases, broken references,
// legacy IDs and different viewer-specific citation overlays reproducibly.
export function compareSynthetic(baseline, count, seed=163394) {
  let state = seed;
  const draw = n => ((state = (Math.imul(state,1664525)+1013904223)>>>0)>>>8)%n;
  const pick = arr => arr[draw(arr.length)];
  let compared = 0;
  let maps = 0;
  while (compared<count) {
    const summary = {text:'test'};
    const folders = Array.from({length:1+draw(5)},(_,i)=>({
      id:'folder:'+i,path:i?'group'+i:'',title:'Folder '+i,
      parentId:i?'folder:'+draw(i):null,summary,
    }));
    if (maps%11===1) folders.push({...folders.at(-1),title:'Duplicate'});
    const nodes = Array.from({length:2+draw(38)},(_,i)=>({
      id:'page:'+i,slug:'test/page'+i,relPath:'Page'+i+'.md',
      title:draw(6)?'Page '+i:'Common',folderId:pick(folders).id,summary,
      kind:draw(8)?'markdown':'source',primaryConcepts:['test'],supportingConcepts:[],
    }));
    if (maps%13===1) nodes.push({...nodes[0],title:'Ambiguous'});
    const edges = Array.from({length:draw(7*nodes.length)},(_,i)=>({
      id:'edge'+i,source:pick(nodes).id,target:draw(12)?pick(nodes).id:'page:missing',
      relationType:pick(['depends-on','related','extends','specializes']),
      direction:pick(['source-to-target','target-to-source','undirected']),
      score:draw(6)/5,origin:draw(3)?'inferred':'authored',explanation:summary,
      evidence:[{kind:'authored',label:'link'+i}],visual:{width:1},
    }));
    const map = {garden:{title:'Map',slug:'test',summary},folders,nodes,edges,
      sourceRevision:'a',scoringVersion:'a',build:{state:'ready',retrievalMode:draw(3)?'semantic':'concept-lexical'}};
    const reference = page=>pick([page.id,page.title,page.slug,page.relPath.toUpperCase(),
      page.relPath.slice(0,-3),page.folderId,'test','missing','/']);
    const chat = () => ({left:pick(nodes).slug.slice(5),right:pick(nodes).slug.slice(5),
      conversations:2+draw(8),question:'test'+draw(9)});
    const original = JSON.stringify(map);
    for(let i=0;i<32 && compared<count;i++) {
      const options = {start:reference(pick(nodes)),depth:draw(5),limit:1+draw(35),
        minWeight:draw(5)/5,relationTypes:pick([[],['related'],['semantic-affinity'],['depends-on','extends']]),
        follow:pick(['in','out',undefined]),includeHierarchy:pick([true,false,undefined]),
        chatLinks:Array.from({length:draw(5)},chat)};
      if(i%2) options.target=reference(pick(nodes));
      if(JSON.stringify(baseline(map,options))!==JSON.stringify(queryThoughtTopologyGraph(map,options)))
        throw Error('Synthetic query '+compared+' differed (seed '+seed+')');
      compared++;
    }
    if (original!==JSON.stringify(map)) throw Error('Map mutation in fixture '+maps);
    maps++;
  }
  return {seed,maps,compared};
}

if (import.meta.main) {
  const {values:f} = parseArgs({options:{before:{type:'string'},synthetic:{type:'boolean'},garden:{type:'string',multiple:true},count:{type:'string'}}});
  const count = Number(f.count ?? (f.synthetic?4096:36));
  if (!f.before || (!f.garden?.length && !f.synthetic) || !Number.isInteger(count) || count<12 || count>(f.garden?.length?1200:100000))
    throw Error('Provide --before <trusted TypeScript module> and --garden <published directory> or --synthetic, optionally --count');
  const baseline = (await import(pathToFileURL(resolve(f.before)).href)).queryThoughtTopologyGraph;
  if (typeof baseline!=='function' || baseline===queryThoughtTopologyGraph) throw Error('A different graph reader is required');
  const report = [];
  if (f.synthetic) report.push(compareSynthetic(baseline,count));
  for (const dir of f.garden??[]) {
    const map=readThoughtTopology(resolve(dir));
    if (!map) throw Error('Cannot read map '+(report.length+1));
    report.push(compareMap(map,baseline,count));
  }
  console.log(JSON.stringify(report,null,2));
}
