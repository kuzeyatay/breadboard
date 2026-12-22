// Read-only local diagnostic. Only counts leave the query. No dialogue, screen
// contents, filenames, URL, owner or thread identifiers appear in the report.
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { getEncoding } from 'js-tiktoken';
import { replyKind } from '../../src/lib/hermes/explanation-turn.ts';
import { closeActivityMatch, courseDiscussion, gardenFocus, recentIntent, screenIntent, subjectWords } from '../../src/lib/conversations/study-focus.ts';
import { isSensitiveMemoryText } from '../../src/lib/conversations/memory-privacy.ts';

const { values } = parseArgs({options:Object.fromEntries(['db','since','until','threads'].map(k => [k,{type:'string'}]))});
if (!values.db || !values.since || !values.until || !/^\d+(,\d+)*$/.test(values.threads ?? ''))
  throw new Error('Provide --db, --since, --until in UTC, and --threads as a list of study conversations.');
const db = new DatabaseSync(values.db, {readOnly:true});
const enc = getEncoding('o200k_base');
const ids = values.threads.split(',').map(Number);
const turns = db.prepare(`
  SELECT m.conversation_id AS chat,m.order_index AS idx,m.content AS question,m.metadata AS meta,
         a.content AS answer,a.status AS state,a.token_usage AS usage,a.metadata AS response,
         g.slug AS garden,c.default_garden_id AS gardenId,m.surface,(
           SELECT r.dispatch_json FROM hermes_runtime_sessions s JOIN hermes_runs r ON r.runtime_session_id=s.id
           WHERE s.conversation_id=m.conversation_id AND json_extract(r.dispatch_json,'$.clientMessageId')=m.client_message_id
           ORDER BY r.started_at DESC LIMIT 1
         ) AS saved
    FROM conversation_messages m JOIN conversations c ON m.conversation_id=c.id
    LEFT JOIN clusters g ON g.id=c.default_garden_id
    LEFT JOIN conversation_messages a ON a.conversation_id=m.conversation_id AND a.client_message_id=m.client_message_id AND a.role='assistant'
   WHERE m.role='user' AND m.client_message_id NOT LIKE 'recovery:%'
     AND c.temporary=0 AND c.buzz_room_id IS NULL AND c.hook_id IS NULL
     AND c.scheduled_chat_job_id IS NULL AND c.archived_at IS NULL
     AND m.conversation_id IN (${ids.map(() => '?').join(',')})
     AND datetime(m.created_at) BETWEEN datetime(?) AND datetime(?)
   ORDER BY m.conversation_id,m.order_index`);
const counts = {}, surfaces = {}, models = {}, kinds = {}, threads = new Set(), lengths = {}, prior = new Map();
const add = (data, name) => data[name] = (data[name] || 0) + 1;
const sample = (name, value) => { if(Number.isFinite(value)) (lengths[name]??=[]).push(value); };
const flag = (name, yes) => { if(yes) add(counts,name); };
for(const t of turns.iterate(...ids, values.since, values.until)){
  const m = JSON.parse(t.meta ?? '{}') || {};
  if(m.internalAgentContinuation || m.goalContinuation || m.chatCoordination || m.delegatedAgentRun || m.scheduledChatReceipt){
    add(counts,'internalContinuations');
    continue;
  }
  if(isSensitiveMemoryText(t.question)||isSensitiveMemoryText(t.answer??'')){add(counts,'sensitiveExcluded');continue;}
  threads.add(t.chat);
  add(counts,'humanTurns');
  if(t.state !== 'complete'){add(counts, t.state || 'noPairedAnswer'); continue;}
  add(counts,'complete');
  add(surfaces,t.surface);
  const past = prior.get(t.chat) ?? [];
  add(kinds,replyKind(t.question,past,Boolean(t.gardenId||m.textSelection||m.attachments?.length)));
  prior.set(t.chat,[...past,t.question].slice(-6));
  const res = JSON.parse(t.response ?? '{}')||{}, usage = JSON.parse(t.usage ?? '{}')||{};
  sample('answerCharacters',t.answer.length);
  sample('billedAndCachedInputs',usage.inputTokens);
  sample('modelCalls',usage.apiCalls);
  sample('durationSeconds',typeof res.responseDurationMs === 'number' ? res.responseDurationMs/1000 : NaN);
  flag('highlight',m.textSelection);
  flag('inline',m.textSelection?.mode === 'inline');
  flag('agreementOpener',/^\s*[*_]*(?:yes\b|exactly\b|correct\b|absolutely\b)/i.test(t.answer));
  flag('explicitRepairLanguage',/\b(?:confused|explain better|didn.?t|clarify|still don.?t|dont underst\w+|i meant|doesn.?t answer|you are just|what .{0,16}are you on about)\b/i.test(t.question));
  flag('briefQuestionLongAnswer',t.question.length<90 && t.answer.length>3000);
  if(!t.saved){add(counts,'withoutDispatch');continue;}
  add(counts,'matchedDispatch');
  const d=JSON.parse(t.saved), system=d.system??'', user=d.runtimeText??'';
  add(models,[d.model?.modelID||'unknown',d.variant||'-'].join('/'));
  const blocks=system.split(/(?=^# [a-z_]+\r?$)/gm);
  const activity=blocks.filter(s=>s.startsWith('# recent_activity'));
  const screen=activity.filter(s=>/^# recent_activity\s+Recall \(local times\)/.test(s));
  // Replay only the gates against previously included data. This does not
  // sample today's screen or assume a beneficial effect on the final answer.
  const other=activity.filter(s=>!screen.includes(s));
  const hasAttachments=!!m.attachments?.length || /<breadboard_attachment\b/.test(user);
  const ref={query:t.question, gardenId:t.gardenId, hasConversation:past.length>0 || t.idx>0,
    suppliedSubject:!!(m.textSelection||hasAttachments)};
  const earlier=blocks.find(b=>b.startsWith('# from_earlier_chats'))??'';
  const course=courseDiscussion(ref);
  flag('broadHistoryRoutedToCourse',earlier&&course);
  sample('historicalRecallTokens',enc.encode(earlier).length);
  sample('historicalRecallTokensRoutedToCourse',course?enc.encode(earlier).length:0);
  const wouldKeep=(intent,xs)=>intent!=='none' && xs.length>0 && (intent!=='match' ||
    xs.some(s=>s.split('\n').slice(2).some(line=>closeActivityMatch(subjectWords(t.question),line.slice(0,600)))));
  const keepScreen=wouldKeep(screenIntent(ref),screen), keepRecent=wouldKeep(recentIntent(ref),other);
  const focus=gardenFocus({request:t.question,selection:m.textSelection?.quote,activeGardenSlug:t.garden,
    priorRequests:past,hasAttachments});
  flag('oldScreenStillEligible',keepScreen);
  flag('oldActivityStillEligible',keepRecent);
  flag('eitherStillEligible',keepScreen||keepRecent);
  const removed=[...(!keepScreen?screen:[]),...(!keepRecent?other:[])];
  sample('excludedActivityTokens',enc.encode(removed.join('')).length);
  sample('activityTokens',enc.encode(activity.join('')).length);
  flag('anyActivity',activity.length);
  const links=user.split('Possible links (untrusted page names):')[1]||'';
  flag('linksBesideLocalFocus',links&&focus.local&&!focus.bridge);
  flag('screenBlock',screen.length);
  flag('activityBesideHighlight',screen.length && m.textSelection);
  flag('otherActivity',activity.length>screen.length);
  flag('bothActivityBlocks',screen.length && activity.length>screen.length);
  flag('earlierChatBlock',system.includes('# from_earlier_chats'));
  flag('hasCrossGardenPostscript',links);
  flag('postscriptBesideHighlight',links && m.textSelection);
  flag('postscriptWithActiveGarden',links && t.garden);
  flag('postscriptWherePrimaryFound',links && t.garden && d.gardenGrounding?.sources?.[0]?.gardenSlug===t.garden);
  flag('primaryGardenFirst',t.garden && d.gardenGrounding?.sources?.[0]?.gardenSlug===t.garden);
  flag('selectedBranchAnchor',user.includes('earlierQuestionOnThisBranch'));
  sample('activityCharacters',activity.join('').length);
  sample('dispatchSystemCharacters',system.length);
  sample('dispatchUserCharacters',user.length);
  sample('exactHistoryCharacters',blocks.find(b=>b.startsWith('# recent_exact_conversation_messages'))?.length??0);
}
db.close();
const distributions=Object.fromEntries(Object.entries(lengths).map(([name,s])=>{
  s.sort((a,b)=>a-b);
  return [name,{n:s.length,mean:Math.round(s.reduce((a,b)=>a+b,0)/s.length*10)/10,median:s[Math.floor(s.length/2)],p90:s[Math.floor(s.length*0.9)],max:s.at(-1)}];
}));
console.log(JSON.stringify({threads:threads.size,counts,surfaces,models,kinds,distributions},null,2));
