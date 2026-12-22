import test from 'node:test';
import assert from 'node:assert/strict';
import { getEncoding } from 'js-tiktoken';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root=mkdtempSync(path.join(tmpdir(),'super-catalogue-'));
process.env.BREADBOARD_DATA_DIR=root;
await import('../scripts/learn-worker-import-hook.mjs');
const { default: db }=await import('../src/lib/db.ts');
const { RUNTIME_AGENT_PROFILES }=await import('../src/lib/hermes/capability-combinations.ts');
const { runtimeAgentBrief }=await import('../src/lib/hermes/runtime-agent-briefs.ts');
const { renderSuperAgentDirective, runtimeAgentChoosingGuide }=await import('../src/lib/hermes/super-agent.ts');
test.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});

const encoder=getEncoding('o200k_base');
const skills=['computer-use','breadboard-use','multisim-agent','write-abstract',
  'agent-loop-engineering','match-style','polish-prose','copy-editing'];
for(const surface of ['dashboard_terminal','garden_chat']){
  test(`${surface} keeps a compact, stable menu, exact worker ids and complete on-demand instructions`,t=>{
    const agents=RUNTIME_AGENT_PROFILES.filter(p=>p.surfaces.includes(surface)).map(a=>({...a,launchable:a.launchableByModel}));
    const inventory={
      skills:skills.map(slug=>({slug,name:slug,description:''})),skillSlugs:skills,
      moreSkillSlugs:[],unlistedSkillCount:0,workflows:[{id:'sample1',name:'Sample',active:true}],
      workflowsReachable:true,connections:['spaces-page'],divisions:[{label:'Software',count:4,examples:[]}],
      specialistCount:4,runtimeAgents:agents,
    };
    const menu=renderSuperAgentDirective(inventory);
    const guide=runtimeAgentChoosingGuide(surface);
    assert.equal(menu,renderSuperAgentDirective({...inventory,skillSlugs:[...skills].reverse()}));
    assert.doesNotMatch(menu,/\$\{|undefined/);
    assert.match(menu,/runtime-agents/);
    for (const agent of agents) {
      const b=runtimeAgentBrief(agent.id);
      if(agent.launchable){
        assert.ok(menu.includes('- '+agent.id+' '),agent.id);
        assert.ok(menu.includes(b.menu??b.does),agent.id);
        assert.ok(guide.includes(b.does)&&guide.includes(b.choose),agent.id);
      } else {
        assert.ok(menu.includes('`'+agent.command+'`'),agent.command);
        assert.ok(!menu.includes('- '+agent.id+' '),agent.id);
      }
    }
    const n=encoder.encode(menu).length;
    t.diagnostic(`${agents.length} entries, ${n} menu tokens, ${encoder.encode(guide).length} guide tokens`);
    assert.ok(n<=3100,'Full catalogue escaped into the stable prompt');
  });
}
