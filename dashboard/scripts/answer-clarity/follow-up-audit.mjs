// Measure what readers explicitly ask for next. A second question can be
// curiosity, a different task or a repair. Never score it as an error.
// No network, model calls, chat text, personal details or IDs in the report.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isSensitiveMemoryText } from '../../src/lib/conversations/memory-privacy.ts';
import { normalizeChatTextSelectionReference } from '../../src/lib/chat-text-selection.ts';
import { selectionClientId } from '../../src/lib/conversations/inline-questions.ts';
import { currentQuestion, requestedStudyTask, wantsFunctionGraph } from '../../src/lib/hermes/answer-scope.ts';
import { breadboardUseCommandText } from '../../src/lib/hermes/breadboard-use-intent.ts';
import { visualizerCommandText } from '../../src/lib/hermes/interactive-visualizer-intent.ts';
import { diagramCommandText } from '../../src/lib/hermes/diagram-intent.ts';

// Intent signals independent of the production reply classifier. These
// deliberately miss implicit requests. Overlapping categories are useful
// here, especially a request for both the reasoning and its visual trace.
const requests = {
  difficulty: /\b(?:confus(?:ed|ing)|i(?:'m| am) (?:still )?lost|don'?t (?:quite |really )?(?:get|understand|follow|see)|didn'?t (?:get|understand|follow)|makes? no sense|too confusing|lost me|doesn'?t (?:click|make sense)|what are you (?:saying|talking about))\b/i,
  omitted: /\b(?:you (?:missed|skip(?:ped)?|forgot|left out|never explained)|you (?:didn'?t|haven'?t|did not) (?:answer|explain|address|tell|mention|include|derive|show)|not what i (?:asked|meant)|that wasn'?t my question)\b/i,
  meaning: /\b(?:what (?:does|do|would) .{0,45}(?:mean|stand for|refer to|represent)|what (?:do you|did you) mean|meaning of|wdym|what(?:'s| is) (?:that|this)(?: called)?\s*[.?!]?$|what is meant by|define )/i,
  reason: /\b(?:why|reason for|what(?:'s| is) the (?:purpose|point|intuition)|what (?:do|would) we gain)\b/i,
  derivation: /\b(?:deriv(?:e|ations?|ing|ed)|prove (?:it|that|this)|proof (?:of|for)|show (?:your|the|me the) (?:math|steps|algebra|calculation)|how (?:did|do) (?:we|you|they) (?:arrive at|obtain|get (?:to |from |this|that))|where (?:did|does) .{1,60} come from)\b/i,
  equation: /\b(?:(?:what|which|where)(?:'s| is| are| was| were)? (?:the |an? |this |that |its )?(?:\w+ ){0,3}(?:equations?|formulas?)|(?:give|show|write|state|provide|use|need|want|derive) (?:me |us |out )?(?:the |an? |all |some |a |its |these )?(?:\w+ ){0,2}(?:equations?|formulas?)|mathematically)\b/i,
  visual: /\b(?:graph (?:it|that|this|the|of)|(?:show|give|make|create|build|draw|need|want|see|use|using|add|provide|include)(?: \w+){0,5} (?:plots?|graphs?|diagrams?|visuals?|visuali[sz]\w*|illustrations?|sketch(?:es)?)|draw (?:it|that|this|the)|plot (?:it|that|this|the|of|a|both)|visuali[sz]e|visually|sketch (?:it|that|this|the))\b/i,
  example: /\b(?:examples?|numerically|with numbers|actual numbers|number[s]? into|substitute (?:the |some )?values)\b/i,
  variation: /\b(?:what if|what (?:would |will )?(?:happen|change)\w* (?:if|when|without)|what about (?:when|if|for)|suppose (?:we|i|you|that)|what would .{1,40} without)\b/i,
  relation: /\b(?:difference between|how (?:do|does|are|is|would|can) .{0,72}(?:relate|connect|link|tie|differ|fit|compare)|connection between|what connects|same as|what has .{1,45} got to do with)\b/i,
  overview: /\b(?:all (?:the )?(?:different )?(?:kinds|types|cases|possibilities|ways|categories)|big picture|how many (?:types|kinds|cases|ways)|hierarchy|classify|categorize|overview of)\b/i,
  continuous: /\b(?:essay|continuous (?:text|explanation|prose)|one (?:text|explanation|piece)|coherent (?:story|text|explanation)|put .{0,25} together|from (?:scratch|the beginning|start to finish))\b/i,
};
export function signals(question) {
  const q = currentQuestion(question).toLowerCase().replaceAll('’', "'").replace(/\s+/g,' ').trim();
  if (!q || q.length > 550) return [];
  const found = Object.keys(requests).filter(name => requests[name].test(q));
  return found.filter(k => !['visual','equation','example'].includes(k) ||
    !/\b(?:no|don'?t|without|do not|skip|remove|omit) (?:\w+ ){0,4}(?:graph|plot|visual|diagram|example|equation|formula|math)/i.test(q));
}

const inc = (bag,k) => { bag[k] = (bag[k] || 0) + 1; };
const group = () => ({ answers: 0, withMore: 0, requests: 0, byAnswer: {}, combinations: {}, sequences: {} });
function count(bag, events) {
  bag.answers++;
  if (!events.length) return;
  bag.withMore++;
  bag.requests += events.length;
  const first = new Map();
  events.forEach(({ tags }, index) => {
    for (const tag of tags) if (!first.has(tag)) first.set(tag,index);
  });
  for (const [a, i] of first) {
    inc(bag.byAnswer,a);
    for (const [b, j] of first) {
      if (a < b) inc(bag.combinations,a+'+'+b);
      if (i < j) inc(bag.sequences,a+' then '+b);
    }
  }
}

// Only a selection can establish a specific parent. Keep that population
// separate from later questions that merely happened nearby in one chat.
// Never attach an explicit child to a sibling. The window is bounded by
// six distinct questions and four hours even for a very long chat.
export function followUps(rows) {
  const totals = { chats: 0, questions: 0, selected: 0, unresolved: 0, duplicate: 0, matched: 0 };
  const direct = group(), linkedChain = group(), nearby = group();
  let chat;
  const byClient = new Map(), byId = new Map(), answers = [], pending = new Map();
  function flush() {
    for (const a of answers) {
      count(direct, a.direct);
      count(linkedChain, a.chain);
      count(nearby, a.window);
    }
    byClient.clear(); byId.clear(); answers.length = 0; pending.clear();
  }
  for (const row of rows) {
    if (row.chat !== chat) { flush(); chat = row.chat; totals.chats++; }
    const { id, client, role, ts, text, selection } = row;
    if (!client || !text?.trim() || isSensitiveMemoryText(text) || !Number.isFinite(ts)) continue;
    if (role === 'assistant') {
      const q = pending.get(client);
      if (!q || q.ts > ts) continue;
      pending.delete(client);
      const answer = { ts, question: q.value, parents: q.parents, direct: [], chain: [], window: [] };
      byClient.set(client,answer); byId.set('msg_'+id,answer);
      answers.push(answer); totals.matched++;
      continue;
    }
    if (role !== 'user') continue;
    totals.questions++;
    const normalized = normalizeChatTextSelectionReference(selection);
    const event = { value: currentQuestion(text).replace(/\s+/g,' ').trim().toLowerCase(), tags: signals(text), ts, parents: [] };
    pending.set(client,event);
    if (!event.value) continue;
    const add = (a,key) => {
      const bucket = a[key];
      if (ts < a.ts || ts-a.ts > 14400 || bucket.length >= 6) return;
      if (a.question === event.value || bucket.some(q=>q.value === event.value)) {
        if (key === 'direct') totals.duplicate++;
        return;
      }
      bucket.push({ value:event.value, tags:event.tags });
    };
    if (!selection) {
      for (const a of answers.slice(-6)) add(a,'window');
      continue;
    }
    totals.selected++;
    const sources = new Set([normalized, ...(normalized?.additionalReplies ?? [])].filter(Boolean)
      .map(s=>/^msg_\d+$/.test(s.sourceMessageId) ? byId.get(s.sourceMessageId) : byClient.get(selectionClientId(s.sourceMessageId))).filter(Boolean));
    if (!sources.size) totals.unresolved++;
    // Retain the nearest six levels at most. A multi-reply can reference
    // several answers from one branch. Credit each ancestor only once.
    const ancestors = new Set(sources);
    for (const a of sources) {
      add(a,'direct');
      for (const parent of a.parents) ancestors.add(parent);
    }
    event.parents = [...ancestors].slice(0,6);
    for (const a of event.parents) add(a,'chain');
  }
  flush();
  return { totals, direct, linkedChain, nearby };
}

// What would auto-select a skill on the same requests? This runs no
// tools. A reduction is a queue for inspection, never a quality score.
export function routing(rows) {
  const counts = { questions:0, browser:0, interactive:0, diagram:0, localGraph:0,
    plan:0, exercise:0, activity:0 };
  const priorMessages = [];
  let chat;
  for (const {chat:id,client,role,surface,text} of rows) {
    if (id!==chat) { chat=id; priorMessages.length=0; }
    if (!client || !text?.trim() || isSensitiveMemoryText(text)) continue;
    if (role==='user') {
      const input={text,surface,authenticated:true,priorMessages};
      counts.questions++;
      if (breadboardUseCommandText(input).automatic) counts.browser++;
      if (visualizerCommandText(input).automatic) counts.interactive++;
      else if (diagramCommandText(input).automatic) counts.diagram++;
      else if (wantsFunctionGraph(text,priorMessages)) counts.localGraph++;
      const task=requestedStudyTask(text);
      if (task) counts[task]++;
    }
    priorMessages.push({role,content:text});
    if (priorMessages.length>6) priorMessages.shift();
  }
  return counts;
}

export function localRows(db,user,since,until) {
  const rows = db.prepare(`
    SELECT c.id chat,m.id,m.client_message_id client,m.role,unixepoch(m.created_at) ts,
      m.content text,m.surface,json_extract(m.metadata,'$.textSelection') selection
    FROM conversations c JOIN conversation_messages m ON c.id=m.conversation_id
    WHERE c.user_id=? AND c.temporary=0 AND c.buzz_room_id IS NULL AND c.hook_id IS NULL
      AND c.scheduled_chat_job_id IS NULL AND c.archived_at IS NULL
      AND m.status='complete' AND m.role IN ('user','assistant')
      AND m.client_message_id NOT LIKE 'recovery:%' AND json_valid(m.metadata)
      AND coalesce(json_extract(m.metadata,'$.personalContextAllowed'),1)<>0
      AND coalesce(json_extract(m.metadata,'$.internalAgentContinuation'),0)=0
      AND coalesce(json_extract(m.metadata,'$.delegatedAgentRun'),0)=0
      AND coalesce(json_extract(m.metadata,'$.chatCoordination'),0)=0
      AND coalesce(json_extract(m.metadata,'$.goalContinuation'),0)=0
      AND coalesce(json_extract(m.metadata,'$.scheduledChatReceipt'),0)=0
      AND datetime(m.created_at) BETWEEN datetime(?) AND datetime(?)
    ORDER BY c.id, m.order_index, m.id`);
  return (function* () {
    for (const r of rows.iterate(user,since,until)) {
      if (r.selection != null) {
        try { r.selection = JSON.parse(r.selection) || true; } catch { r.selection = true; }
      }
      yield r;
    }
  })();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {values:v} = parseArgs({options:{db:{type:'string'},user:{type:'string'},since:{type:'string'},until:{type:'string'},routing:{type:'boolean'}}});
  if (!v.db || !/^[1-9]\d*$/.test(v.user??'') || !Number.isFinite(Date.parse(v.until)) ||
      (v.since && !(Date.parse(v.since)<=Date.parse(v.until)))) throw new Error('Use --db <local SQLite file> --user <numeric id> --until <UTC> [--since <UTC>].');
  const db = new DatabaseSync(v.db,{readOnly:true});
  const analyze = v.routing ? routing : followUps;
  try { console.log(JSON.stringify(analyze(localRows(db,Number(v.user),v.since??'2000-01-01',v.until)),null,2)); }
  finally { db.close(); }
}
