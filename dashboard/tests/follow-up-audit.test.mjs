import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { followUps, localRows, routing, signals } from '../scripts/answer-clarity/follow-up-audit.mjs';

const sel = sourceMessageId => ({sourceMessageId,id:'abc',mode:'inline',quote:'word',start:0,end:4});
const ask = (n, text, source, ts=n*10) => ({chat:1,client:'c'+n,id:2*n,role:'user',ts,text,selection:source && sel(source)});
const pair = q => [q, {chat:q.chat,client:q.client,id:q.id+1,role:'assistant',ts:q.ts+1,text:'A unique turn.'}];

test('A request can move between representations, without counting opposition as interest', () => {
  assert.deepEqual(signals('Why did that fail? I still don’t get it.').sort(), ['difficulty','reason']);
  assert.deepEqual(signals('Can you derive that equation and plot it?').sort(), ['derivation','equation','visual']);
  assert.deepEqual(signals('Can you show the plot?'), ['visual']);
  assert.deepEqual(signals('Please do not include a plot.'), []);
  assert.deepEqual(signals('Now put that all together as an essay.'), ['continuous']);
  assert.deepEqual(signals('One sentence.\n\n(Asked about this highlighted passage: "why derive and plot it?")'), []);
});

test('Only true linked answers count as ancestors. Siblings and external texts stay separate', () => {
  const rows=[
    ...pair(ask(1,'Name a joint.')),
    ...pair(ask(2,'Can you give an example?','client:c1:assistant')),
    ...pair(ask(3,'What does it mean?','msg_3')),
    ask(4,'Why?','c2'), ask(5,'Why?','c2'),
    ask(6,'Derive it','pdf:12'), ask(7,'What if we clamp it?',null),
    ask(8,'Give a graph','c1',20000),
    {...ask(9,'Where is the equation?','c1'),chat:2},
  ];
  const r=followUps(rows);
  assert.deepEqual(r.direct.byAnswer,{example:1,meaning:1,reason:1});
  assert.deepEqual(r.direct.combinations,{'example+meaning':1});
  assert.deepEqual(r.direct.sequences,{'example then meaning':1});
  assert.deepEqual(r.linkedChain.byAnswer,{example:1,meaning:1,reason:2});
  assert.deepEqual(r.nearby.byAnswer,{variation:3});
  assert.equal(r.totals.unresolved,2);
  assert.equal(r.totals.duplicate,1);
  assert.doesNotMatch(JSON.stringify(r),/Name a joint|msg_3|Give a graph|unique turn|clamp|pdf:12/);
});

test('Bounds apply to message count and age. A reply cannot introduce duplicate ancestors', () => {
  const rows=pair(ask(1,'Source'));
  for(let i=2;i<=8;i++) rows.push(...pair(ask(i,'Explain this case '+i,'c'+(i-1))));
  rows.push(ask(9,'I am confused','c8'));
  const request=ask(10,'Give an example','c8');
  request.selection={...request.selection,wholeMessage:true,mode:'chat',
    additionalReplies:[{...sel('c7'),id:'def',wholeMessage:true,mode:'chat'}]};
  rows.push(request);
  const r=followUps(rows);
  assert.equal(r.linkedChain.byAnswer.difficulty,6);
  assert.equal(r.linkedChain.byAnswer.example,5);
  assert.equal(r.direct.byAnswer.example,2);
});

test('routing produces counts only and cannot borrow a function from another chat',()=>{
  const rows=[
    ...pair(ask(1,'Give me a reading order for these books.')),
    {...ask(2,'Placeholder'),role:'assistant',text:'We have f(t)=t+7.'},
    ask(3,'Plot it.'),
    {...ask(4,'Plot it.'),chat:2},
    {...ask(5,'Give me one practice problem about prices.'),chat:2},
  ].map(r=>({...r,surface:'garden_chat'}));
  const counts=routing(rows);
  assert.equal(counts.questions,4);
  assert.equal(counts.plan,1);
  assert.equal(counts.exercise,1);
  assert.equal(counts.localGraph,1);
  assert.ok(Object.values(counts).every(Number.isInteger));
});

test('No recent or selected parent can come from an ineligible record', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE conversations (id,user_id,temporary,buzz_room_id,hook_id,scheduled_chat_job_id,archived_at);
      INSERT INTO conversations VALUES(1,1,0,NULL,NULL,NULL,NULL),(2,1,1,NULL,NULL,NULL,NULL),(3,4,0,NULL,NULL,NULL,NULL),(4,1,0,3,NULL,NULL,NULL);
      CREATE TABLE conversation_messages (id,conversation_id,client_message_id,role,created_at,content,metadata,status,order_index,surface);`);
    const add=db.prepare("INSERT INTO conversation_messages VALUES(?,?,?,?,'2025-01-02',?,?,'complete',?,'garden_chat')");
    for(const [n,meta] of [{},{goalContinuation:true},{personalContextAllowed:false},{delegatedAgentRun:{}}].entries()) {
      for(const q of pair(ask(n+1,'Describe a road'))) add.run(q.id,1,q.client,q.role,q.text,JSON.stringify(meta),q.id);
    }
    for(const c of [2,3,4]) add.run(1,c,'extra','user','Other','{}',1);
    add.run(56,1,'follow','user','Why?',JSON.stringify({textSelection:sel('c1')}),56);
    const r=followUps(localRows(db,1,'2025-01-01','2025-01-03'));
    assert.equal(r.totals.chats,1);
    assert.equal(r.totals.matched,1);
    assert.equal(r.totals.questions,2);
    assert.equal(r.direct.byAnswer.reason,1);
    assert.equal([...localRows(db,1,'2025-01-01','2025-01-01')].length,0);
  } finally { db.close(); }
});
