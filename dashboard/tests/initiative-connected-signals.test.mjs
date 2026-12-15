import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { InitiativeStore } from '../src/lib/initiative/store.ts';
import { runInitiativePass } from '../src/lib/initiative/engine.ts';
import { initiativeSignals } from '../src/lib/initiative/opportunities.ts';
import { briefPrompt, initiativeMessageNote, researchPrompt, scoutUserContent } from '../src/lib/initiative/minds.ts';

const task = { id:'task:3',source:'task',title:'Revise the Asteria exhibition',summary:'Include the new budget.' };
const decision = { id:'memory:1',source:'memory',title:'Asteria requires a sponsor credit',summary:'Remembered decision.' };

test('only changed records trigger a new pass but a relevant earlier decision travels with the edit', async t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1)');
  const store = new InitiativeStore(db);
  const now = new Date(2026,11,12,14);
  const before = initiativeSignals([task,decision]);
  const after = initiativeSignals([{...task,summary:'Replace the sponsor logo before the print run.'},decision]);
  assert.notEqual(after[0].id,before[0].id);
  assert.equal(after[1].id,before[1].id);
  store.updateSettings(1,{mode:'practice',sources:{web:false}});
  store.saveInterestMap(1,'Exhibition planner',now.getTime());
  store.markSignalsSeen(1,before.map(s => s.id),now.getTime());
  let sent;
  const deps = {
    store,now:()=>now,ownerActive:()=>false,allowanceUsedPercent:async()=>0,telegramReady:()=>true,
    signals:async()=>after,ownerModel:async()=>'',scout:async(_,input)=>{
      sent=JSON.parse(scoutUserContent(input));
      return {candidates:[]};
    },send:()=>assert.fail('practice cannot deliver'),
  };
  const pass = await runInitiativePass(1,deps);
  assert.equal(pass.trace.newSignals,1);
  assert.equal(sent.newSignals[0].title,task.title);
  assert.equal(sent.relatedObservations[0].title,decision.title);
  assert.deepEqual(sent.possibleConnections,[[1,2]]);
  assert.doesNotMatch(JSON.stringify(sent),/memory:1|task:3/);
  const repeat = await runInitiativePass(1,deps,{force:true});
  assert.equal(repeat.reason,'nothing_new');
});

test('the scout sees remote event timing, with no free-slot or connected-app leads', () => {
  const rows = initiativeSignals([
    { id:'event',source:'calendar',title:'Fieldwork',summary:'Bring goggles.',
      calendar:{kind:'event',start:'2026-12-15T10:30',end:'2026-12-15T12:30',location:'Room 4'} },
    { id:'gap',source:'calendar',title:'Opening',summary:'',calendar:{kind:'gap'} },
    { id:'conn',source:'connection',title:'GitHub',summary:'Connected.' },
  ]);
  assert.equal(rows.length,1);
  assert.match(rows[0].summary,/10:30.*12:30.*Room 4.*goggles/);
});

test('an offline note carries the confirmed change, consequence, limits and offer without duplicate fragments', () => {
  const item = {key:'print',title:'Asteria print run',origin:'scout',situation:'Poster ready to print'};
  const note = initiativeMessageNote(item,{
    claim:'The Asteria printer moved the cutoff to Thursday',
    whyItMatters:'That leaves one day for the poster proof.',
    unverified:'I couldn’t verify the deposit.', condition:'Only approved artwork can go to print.',
    did:'I saved the proof.', offer:'Want me to check the artwork against the new spec?',
    sourceUrls:['https://example.test/printing'],
  });
  assert.equal(note.facts.subject,item.title);
  assert.match(note.fallback,/Thursday\. That leaves.*proof\.\n\nOnly approved.*deposit\. I saved the proof\.\n\nWant.*\?\n\nhttps:/);
  assert.ok(note.mustInclude.includes('I couldn’t verify the deposit.'));
});

test('research, delivery and morning messages use the same direct voice without losing a caveat', () => {
  const item = {key:'studio',title:'Studio hours',origin:'agent',situation:'Checking the new hours'};
  const now = new Date('2026-12-12T10:00:00Z');
  const note = initiativeMessageNote(item,{
    claim:'What changed: The studio now closes at six.', whyItMatters:'That gives you an hour after class.',
    unverified:'I couldn’t check Saturday’s hours.', offer:'Offer: Should I check the train times', sourceUrls:[],
  });
  for (const prompt of [note.event, researchPrompt(item,'',now), briefPrompt('',[],now)]) {
    assert.match(prompt,/You're Bread, texting them/);
    assert.match(prompt,/Give the useful news first/);
  }
  assert.equal(note.fallback,'The studio now closes at six. That gives you an hour after class.\n\nI couldn’t check Saturday’s hours.\n\nShould I check the train times?');
  assert.deepEqual(note.mustInclude,['I couldn’t check Saturday’s hours.']);
});
