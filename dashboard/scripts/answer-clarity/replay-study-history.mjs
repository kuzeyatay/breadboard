// Offline routing and input budget audit. Reads the chosen user's local
// history in chronological order. No prompts, answers, titles, IDs, personal
// details or screen contents appear in the report. No model or network.
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { getEncoding } from "js-tiktoken";
import { replyKind, replyDepthPolicy } from "../../src/lib/hermes/explanation-turn.ts";
import { requestedStudyTask } from "../../src/lib/hermes/answer-scope.ts";
import { studyContinuity, studyTopics } from "../../src/lib/conversations/study-context.ts";
import { isSensitiveMemoryText } from "../../src/lib/conversations/memory-privacy.ts";
import { recentIntent, screenIntent } from "../../src/lib/conversations/study-focus.ts";
import { inlineQuestionTrail, selectionClientId } from "../../src/lib/conversations/inline-questions.ts";
import { inlineReplyContext, readInlineReply } from "../../src/lib/conversations/inline-replies.ts";
import { normalizeChatTextSelectionReference } from "../../src/lib/chat-text-selection.ts";

const { values:v } = parseArgs({options:{
  ...Object.fromEntries(["db","user","since","until","threads"].map(k=>[k,{type:"string"}])),
  "inline-readback":{type:"boolean"},
}});
if (!v.db || !/^[1-9]\d*$/.test(v.user ?? "") || !v.until || (v.threads && !/^\d+(,\d+)*$/.test(v.threads))) {
  throw new Error("Provide --db <local SQLite file>, --user <numeric id>, --until <UTC>. Optional --since, --threads <id,id,...>.");
}
const threads = v.threads?.split(",").map(Number) ?? [];
const db = new DatabaseSync(v.db,{readOnly:true});
const enc = getEncoding("o200k_base");
const counts = {}, kinds = {}, beforeEssay = {}, afterEssay = {}, screen = {}, activity = {}, costs = {}, cached = new Map();
const pending = new Map();
const add=(bag,key)=>{bag[key]=(bag[key]??0)+1;};
const flag=(name,yes)=>{if(yes)add(counts,name);};
const sample=(name,n)=>{(costs[name]??=[]).push(n);};
const cueCost=cue=>{if(!cached.has(cue))cached.set(cue,enc.encode(cue).length);return cached.get(cue);};
const messages=db.prepare(`SELECT m.id,m.conversation_id,m.order_index,m.client_message_id,m.status,m.role,m.content,
    json_object('textSelection',json_extract(m.metadata,'$.textSelection'),
      'internalAgentContinuation',json_extract(m.metadata,'$.internalAgentContinuation'),
      'delegatedAgentRun',json_extract(m.metadata,'$.delegatedAgentRun'),
      'goalContinuation',json_extract(m.metadata,'$.goalContinuation'),
      'scheduledChatReceipt',json_extract(m.metadata,'$.scheduledChatReceipt'),
      'chatCoordination',json_extract(m.metadata,'$.chatCoordination'),
      'personalContextAllowed',json_extract(m.metadata,'$.personalContextAllowed')) metadata,
    json_array_length(m.metadata,'$.attachments') as attached,c.default_garden_id AS gardenId,c.surface
  FROM conversations c JOIN conversation_messages m ON m.conversation_id=c.id
  WHERE c.user_id=? AND c.temporary=0 AND c.buzz_room_id IS NULL AND c.hook_id IS NULL
    AND c.scheduled_chat_job_id IS NULL AND c.archived_at IS NULL AND json_valid(m.metadata)
    AND datetime(m.created_at) BETWEEN datetime(?) AND datetime(?)
    ${threads.length ? `AND c.id IN (${threads.map(()=>"?").join(",")})` : ""}
  ORDER BY c.id,m.order_index`);
// Approximate the 24-row agent window (including the reserved question)
// using only eligible rows. Recover a directly selected pair as production
// does, without connecting the application to a live writable store.
function recentWindow(rows,selection) {
  const recent=rows.slice(-23);
  if(selection?.mode!=="inline" || /^(?:pdf|web|quartz):/.test(selection.sourceMessageId)) return recent;
  const id=selectionClientId(selection.sourceMessageId);
  const answer=rows.findLast(r=>r.role==="assistant" &&
    (r.client_message_id===id || selection.sourceMessageId==="msg_"+r.id));
  const user=answer&&rows.findLast(r=>r.role==="user" && r.client_message_id===answer.client_message_id);
  if(!user || user.order_index>=answer.order_index ||
      [user,answer].some(r=>JSON.parse(r.metadata).personalContextAllowed===false)) return recent;
  const extra=[user,answer].filter(r=>!recent.includes(r));
  if(extra.length)add(counts,"restoredSelectedParent");
  return [...extra,...recent];
}
const leadCounts={};
// Estimate the body token difference on eligible inline turns. Check exact
// readback of every distinct excerpt, without emitting any of the text.
const verifiedReplies = new Set(), changedChats = new Set();
function checkInline(input,window,selection){
  if(selection?.mode!=="inline" || !["dashboard_terminal","garden_chat"].includes(input.surface)) return;
  const recent = window.slice(-23);
  const plan=inlineReplyContext(recent,input.content,{
    messages:window,selection,before:input.order_index,conversationId:input.conversation_id,
  },true);
  let saved=0;
  for(let i=0;i<recent.length;i++){
    const row=recent[i],projected=plan.messages[i];
    if(row===projected)continue;
    if(row.role!=="assistant")throw new Error("A question was shortened");
    saved+=cueCost(row.content)-cueCost(projected.content);
    if(selection.wholeMessage && row.content===selection.quote && !plan.references.some(r=>r.id===row.id)){
      add(counts,"exactWholeReplyCopies");
      continue;
    }
    if(verifiedReplies.has(row.id))continue;
    let query=String(row.id), body="";
    do{
      const read=readInlineReply(db,Number(v.user),input.conversation_id,input.client_message_id,plan.references,query);
      if(!read?.text || body.length>=row.content.length)throw new Error("Could not read the recorded reply");
      body+=read.text;
      query=read.nextQuery;
    }while(query);
    if(body!==row.content)throw new Error("Reopened content changed");
    verifiedReplies.add(row.id);
  }
  add(counts,"inlineEligibleSurface");
  sample("inlineSavedTokens",saved);
  if(plan.messages===recent)return;
  changedChats.add(input.conversation_id);
  add(counts,"changedInlineRequests");
  sample("changedInlineSavedTokens",saved);
}
let chat, history=[], prior=[], previous, previousKind, completed = new Set(), recentCompleted=[];
for(const m of messages.iterate(Number(v.user),v.since??"2000-01-01",v.until,...threads)){
  if(m.conversation_id!==chat){chat=m.conversation_id;history=[];prior=[];recentCompleted=[];pending.clear();completed.clear();previous=undefined;previousKind=undefined;add(counts,"chats");}
  if(m.status!=="complete" || m.client_message_id?.startsWith("recovery:") || isSensitiveMemoryText(m.content))continue;
  const meta=JSON.parse(m.metadata);
  if(!meta || meta.internalAgentContinuation||meta.chatCoordination||meta.goalContinuation||meta.scheduledChatReceipt||meta.delegatedAgentRun)continue;
  if(meta.personalContextAllowed===0)m.metadata=JSON.stringify({...meta,personalContextAllowed:false});
  if(m.role==="user"){
    const selection=normalizeChatTextSelectionReference(meta.textSelection);
    const window=recentWindow(history,selection);
    const branch=selection?.mode==="inline" ? inlineQuestionTrail(window,chat,m.order_index,selection.sourceMessageId) : undefined;
    const questions=branch?.questions??prior.slice(-8);
    const start=performance.now();
    const context=studyContinuity(m.content,{messages:window,conversationId:chat,before:m.order_index,selection});
    sample("continuityMs",performance.now()-start);
    const studied=!!(m.gardenId||selection||m.attached||context);
    const kind=replyKind(m.content,questions,studied);
    const ref={query:m.content,gardenId:m.gardenId,suppliedSubject:!!(selection||m.attached),hasConversation:prior.length>0};
    add(counts,"requests");add(kinds,kind);add(screen,screenIntent(ref));add(activity,recentIntent(ref));
    const began=performance.now();
    const policy=replyDepthPolicy(m.content,questions,studied,selection);
    sample("styleMs",performance.now()-began);
    const base=cueCost(policy);
    const plot=policy.includes("bb-plot");
    flag("plotRecipe",plot);
    flag("plotRecipeOnSelection",plot && selection);
    flag("studyTaskOnly",!!requestedStudyTask(m.content));
    const size=context?enc.encode(context).length:0;
    sample("styleTokens",base);sample("historyCueTokens",size);sample("bothTokens",base+size);
    flag("eligibleForLocalGardenSearch",m.gardenId && studyTopics(m.content).length);
    flag("withContinuity",context);flag("inline",selection?.mode==="inline");
    flag("withContinuityOnHighlight",context&&selection);
    flag("linkedPreviousSymbolUse",context.includes("Compare the letter"));
    if(v["inline-readback"] && meta.personalContextAllowed!==0 && meta.personalContextAllowed!==false)
      checkInline(m,window,selection);
    if(kind==="essay"||kind==="revision"){
      add(counts,"longForm"); add(beforeEssay,previousKind??"start");
      flag("afterQuestions",prior.length);flag("afterTwoOrMore",prior.length>=2);
      flag("afterCompleted",completed.size);
      flag("afterTwoDistinctCompleted",completed.size>=2);
      flag("repeatOfLastRequest",prior.at(-1)?.trim()===m.content.trim());
      flag("carriedGaps",context.includes("earlierQuestions"));
      // These descriptions overlap. Count each at most once per request
      // across its preceding six answered turns. Do not equate retries with
      // learning, or interpretation of text with an outcome measure.
      if(recentCompleted.length){
        const lead=recentCompleted.slice(-6);
        const contains=pattern=>lead.some(t=>t.question.length<=500 && pattern.test(t.question));
        for(const [label,present] of Object.entries({
          onHighlight:lead.some(t=>t.inline),
          earlierWriting:lead.some(t=>["essay","revision","transcript"].includes(t.kind)),
          statedDifficulty:contains(/\b(?:confused|lost|don['’]?t (?:get|understand|know|follow|see)|missing|skipped|forgot)\b/i),
          motivation:contains(/\b(?:why|motivat\w*|point of|incentive|reason for|what (?:do|does) .{0,30} gain)\b/i),
          deriveOrProve:contains(/\b(?:deriv\w*|prove|proof|show me how)\b/i),
          checkOrDefine:lead.some(t=>["check","definition","notation","clarify","claims"].includes(t.kind)),
        })) if(present)add(leadCounts,label);
      }
    }
    if(previous){
      const afterDraft=previousKind==="essay"||previousKind==="revision";
      flag("afterLongForm",afterDraft);
      if(afterDraft) add(afterEssay,kind);
      if(["clarify","repair","notation","step","revisit"].includes(kind)){
        add(counts,"clarificationFollowUps");
        flag("followingLongForm",previousKind==="essay"||previousKind==="revision");
        flag("followingLongReply",previous.answerSize>3000);
      }
    }
    previousKind=kind;previous={key:m.client_message_id,kind,question:m.content.trim(),preceding:completed.size,inline:selection?.mode==="inline"};
    pending.set(m.client_message_id,previous);
    prior.push(m.content);
  }else if(m.role==="assistant" && pending.has(m.client_message_id)){
    const matched=pending.get(m.client_message_id);
    pending.delete(m.client_message_id);
    matched.answerSize=m.content.length;
    if(matched.kind==="essay"||matched.kind==="revision"){
      sample("longFormAnswerCharacters",matched.answerSize);
      flag("longFormAnswered",matched.answerSize>0);
      flag("longFormAnsweredAfterTwo",matched.answerSize>0 && matched.preceding>=2);
    }
    if(matched.answerSize>0){completed.add(matched.question);recentCompleted.push(matched);}
    add(counts,"pairedAnswers");
  }
  history.push(m);
}
db.close();
if(v["inline-readback"]){
  counts.reopenedReplies=verifiedReplies.size;
  counts.changedChats=changedChats.size;
}
for(const [k,nums] of Object.entries(costs)){
  nums.sort((a,b)=>a-b);
  const avg=nums.reduce((s,n)=>s+n,0)/nums.length;
  costs[k]=[avg,nums[Math.floor(nums.length*.5)],nums[Math.floor(nums.length*.95)],nums.at(-1)].map(n=>Number(n?.toFixed(3)));
}
console.log(JSON.stringify({counts,kinds,beforeEssay,afterEssay,leadCounts,screen,activity,distribution:["mean","median","p95","max"],costs},null,2));
