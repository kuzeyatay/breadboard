// Server-only projection from checked private work to a clickable request.
// Keep opaque subject keys here. Never pass mail bodies, comments, filenames
// containing paths, provider handles, links or attachments to the card writer.
import { createHash } from "node:crypto";
import { connectedLeads, type ConnectedLead } from "../initiative/connected-opportunities.ts";
import type { Reading } from "../initiative/connected-inbox.ts";
import type { Signal } from "../initiative/engine.ts";
import { provider } from "../initiative/connected-context.ts";
import { projectIdea, subjectName } from "../initiative/connected-tools.ts";
import { revisedText, safeText } from "../initiative/connected-reading.ts";
import { localDay } from "../initiative/gate.ts";
import { safeCardText } from "./reasons.ts";
import { mailPreview } from "./source-context.ts";
import { mailDecision, teamDecision } from "./connected-details.ts";
import type { RecommendationEvidence as Evidence } from "./types.ts";

function key(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0,24);
}

export function previewEvidence(items: readonly Reading[]): Evidence[] {
  return items.flatMap((item): Evidence[]=>{
    if ((item.source !== "gmail" && item.source !== "outlook") || !item.preview) return [];
    const preview = mailPreview(item.preview.text,item.preview.names);
    if (!preview) return [];
    return [{source:item.source,id:item.source+":"+key(item.id),title:item.title,timestamp:item.timestamp,
      ...preview,sender:item.preview.sender,calendarAttachment:item.preview.calendar || undefined}];
  });
}

function proposal(lead: ConnectedLead, now: Date) {
  const {record} = lead;
  const {action,source,related} = record;
  const calendar = related.find(r=>r.source==="calendar");
  const task = related.find(r=>["task",provider.googleTasks,provider.todoist].includes(r.source));
  const file = related.find(r=>r.source==="garden file");
  const review = related.find(r=>r.source===provider.github || r.source===provider.drive);
  const title = subjectName(record.title);
  const topic = subjectName(calendar?.title ?? task?.title ?? review?.title ?? record.title);
  const body = [record.latest,...record.documents.map(doc=>doc.text)].join(" ");
  const labels = new Set([source]);
  if (record.documents.some(doc=>doc.name.startsWith("Google Drive · "))) labels.add(provider.drive);
  if (!safeText(body)) return;
  const context = (detail: typeof calendar) => {
    if (detail) labels.add(detail.source==="task" ? "Plan" : detail.source==="calendar" ?
      (detail.summary.startsWith(provider.outlookCalendar) ? provider.outlookCalendar : "Calendar") :
      detail.source==="garden file" ? "Garden" : detail.source==="chat" ? "Recent chat" : detail.source);
  };
  const make = (prompt: string, reason: string, priority: number) => ({
    prompt, reason, label:[...labels].join(" · "), priority, title:topic,
  });
  if (action==="task" || action==="request") {
    const team = teamDecision(record);
    if (team && team.prompt.length<=240) return team;
  }
  const mail = mailDecision(record,now);
  if (mail && mail.prompt.length<=240) {
    context(mail.context);
    return {...make(mail.prompt,mail.reason,mail.priority),title:subjectName(mail.context?.title??"") || topic || source};
  }
  if (!title || !topic) return;
  const doc = record.documents.length > 0;
  const start = calendar && new Date(calendar.timestamp ?? "");
  const today = start && Number.isFinite(start.getTime()) && localDay(start)===localDay(now);
  const clock = today && !/\b(?:all.day|midnight)\b/i.test(calendar!.summary)
    ? calendar!.summary.match(/^\D{0,32}\d{4}-\d\d-\d\d[T ]([012]\d:[0-5]\d)/)?.[1] : undefined;
  const opening = calendar ? `You have ${topic}${clock ? " at "+clock+" today" : today ? " today" : " on your calendar"}.` :
    `Your plan includes “${topic}”.`;
  if (action==="failedCheck") {
    const raw = record.latest.match(/failed at “([^”]+)”/)?.[1] ?? "";
    const step = /^run (?:the )?(?:unit |integration |end[- ]to[- ]end |browser |build )?(?:tests?|checks?|lint|build|typecheck)$/i.test(raw)
      ? raw : subjectName(raw);
    if (step) return make(`Compare the failed “${step}” step in ${title} with its last passing run. What should I test first?`,
      `The latest push to ${title} failed at “${step}”. Comparing runs can narrow down what changed.`,78);
    return;
  }
  if (action==="comment" && file && subjectName(file.title)) {
    context(file);
    return make(`Compare the open Drive comment on “${title}” with “${file.title}” in my Garden and draft the smallest edit that addresses it.`,
      "A reviewer left an open comment in Drive. Your Garden has a similarly named file to check first.",71);
  }
  if (action==="comment") {
    context(calendar ?? task);
    const target = /\b(?:formula|calculation|units?|axes|axis|graph|plot)\b/i.test(body) ? "the calculation or figure" :
      /\b(?:source|citation|reference)\b/i.test(body) ? "the supporting source" : "the passage it refers to";
    return make(`Check ${target} mentioned in the open Drive comment on “${title}” and draft a revision.`,
      calendar || task ? `${opening} There’s still an open comment on the file in Drive.` :
        `Someone left feedback on “${title}” in Drive. The thread is still open.`,today ? 76 : 65);
  }
  if (action==="review" || action==="assigned") {
    const change = subjectName(record.latest.match(/Files in this review: ([^,]+?)(?:,|\.$)/)?.[1]?.split("/").at(-1) ?? "");
    const name = title.split(" · ")[0];
    const request = action==="review";
    return make(request ? `Review ${name} on GitHub. Which behavior should I test${change ? " around "+change : " before approving"}, and what would count as a failure?`
      : `Turn ${name} on GitHub into acceptance checks and identify which one to verify first.`,
      request ? `GitHub lists a review request for ${title}.${change ? " The change includes "+change+"." : ""}` :
        `GitHub lists ${title} as open and assigned to you.`,request ? 70 : 56);
  }
  if (calendar && revisedText.test(record.latest+" "+record.title)) {
    context(calendar);
    const detail = /\b(?:hall|room|location|zaal|lokaal)\b/i.test(body) ? "room and time" : "time and requirements";
    return make(`Compare the ${detail} for “${topic}” in ${source} and my calendar. Which update applies to me?`,
      `${opening} ${source} mentions a change that could affect your plans.`,today ? 84 : 72);
  }
  if (record.possibleOffer && (calendar || task)) {
    context(calendar ?? task);
    if (record.offerApp) labels.add(record.offerApp);
    return make(`For “${topic}”, ${record.possibleOffer}.`,
      `${opening} I can use the details from ${source} to draft a first version here.`,65);
  }
  if (action==="request" || action==="task") {
    const linked = review ?? calendar ?? task;
    context(linked);
    if (action==="request" && linked) {
      const channel = source === provider.slack ? "Slack" : "Teams";
      if (linked.source === provider.github) {
        return make(`Check “${topic}” on GitHub against the ${channel} request. Draft a reply with the test to run and what’s still undecided.`,
          `A ${source} message refers to an open change on GitHub.`,72);
      }
      if (linked.source === provider.drive) return make(
        `Check “${topic}” in Drive against the ${channel} request. Draft a reply naming the edit and anything still unclear.`,
        `There’s feedback on the same document in Drive and a request in ${source}.`,69);
      return make(`Check the full ${channel} request against “${topic}”. Draft a reply with what’s confirmed and what still needs a decision.`,
        `${opening} Someone asked about it in ${source}.`,67);
    }
    if (action==="task" && linked && title !== topic) {
      return make(`Compare “${title}” in ${source} with “${topic}”. Which dates or requirements differ, and what should I clarify?`,
        `Your open task in ${source}${record.due ? " is dated "+record.due : ""}. There’s a related entry in ${[...labels].at(-1)}.`,lead.today ? 75 : 60);
    }
  }
  if (doc && file && subjectName(file.title)) {
    context(file);
    return make(`Check “${file.title}” in my Garden against the requirements in “${title}” from ${source}. Which parts need changes?`,
      `You have a matching file in your Garden. ${source} includes instructions you can compare with that version.`,74);
  }
  if (doc && (calendar || task)) {
    context(calendar ?? task);
    const instructions = record.documents.map(f=>f.text).join(" ");
    const units = /\bseconds\b/i.test(instructions) && /\bvolts\b/i.test(instructions);
    const check = /\b(?:axis|axes|plot|labelled graph)\b/i.test(instructions) ?
      {action:"check the units and axis labels on my plot",why:units ? "The handout uses seconds and volts." : "The handout covers how to label the plot."} :
      /\b(?:rubric|marking|grading|criteria)\b/i.test(instructions) ?
        {action:"turn the grading criteria into checks for my draft",why:"The document includes grading criteria."} :
      /\b(?:submit|deliverables?|upload|deadline)\b/i.test(instructions) ?
        {action:"list exactly what to submit, in which formats and by when",why:"The document gives submission instructions."} : undefined;
    const code = topic.match(/\b(?:[a-z]{2,6}\d{2,5}[a-z]?|\d{1,2}[a-z]{2,5}\d{1,3})\b/i)?.[0];
    const origin = labels.has(provider.drive) && source!==provider.drive ? "Drive file linked in "+source :
      source===provider.gmail || source===provider.outlook ? "attachment in "+source : "document in "+source;
    const request = code ? `Use the ${code} ${origin}` : `For “${topic}”, use the ${origin}`;
    if (check) return make(`${request} to ${check.action}.`,`${opening} ${check.why}`,today ? 81 : 69);
  }
  if (task && (source===provider.gmail || source===provider.outlook || source===provider.drive) &&
      /\b(?:due|deadline|instead|revised|correction|uiterlijk)\b/i.test(body)) {
    context(task);
    return make(`Check the latest deadline for “${topic}” in ${source} against my task. What changed, if anything?`,
      `Your task and the recent instructions in ${source} refer to the same work. Check the date before adjusting your plan.`,71);
  }
}

function prepared(id:string,title:string,priority:number,idea:{prompt:string;reason:string;label:string},relatedIds:string[]): Evidence[] {
  const {prompt,reason,label} = idea;
  if (prompt.length > 240 || !safeCardText(prompt) || !safeCardText(reason) || !safeText(reason)) return [];
  return [{id:"connected-action:"+key(id),source:"connection",title,summary:reason,relatedIds,
    connectionAction:{label,prompt,priority}}];
}

export function connectedActionEvidence(readings: Reading[], evidence: Evidence[], drafts: Signal[], tools: ReadonlySet<string>, now: Date) {
  const signals: Signal[] = evidence.flatMap(item=>{
    if (item.lesson || (item.calendar && (item.calendar.kind !== "event" || item.calendar.status==="recently-ended"))) return [];
    return [{id:item.id,title:item.title,source:item.source,timestamp:item.timestamp,summary:item.calendar ?
      [item.calendar.start,item.calendar.end,item.calendar.allDay && "(all day)",item.calendar.location,item.summary].filter(Boolean).join(" ") : item.summary}];
  });
  const actions = connectedLeads(readings,[...signals,...drafts],now,tools).flatMap(lead=>{
    const idea = proposal(lead,now);
    if (!idea) return [];
    const refs = [{title:lead.record.title,source:lead.record.source,timestamp:lead.record.when}, ...lead.record.related];
    const used = evidence.filter(row=>refs.some(r=>r.title===row.title && r.timestamp===row.timestamp &&
      r.source===(row.source==="gmail" ? provider.gmail : row.source==="outlook" ? provider.outlook : row.source)));
    const chats = used.filter(row=>row.source==="chat" && row.title===idea.title);
    const conversationId = idea.label.split(" · ").includes("Recent chat") && chats.length===1 ? chats[0].conversationId : undefined;
    return prepared(lead.candidate.key,idea.title,idea.priority,idea,used.map(row=>row.id)).map(row=>({...row,conversationId}));
  });
  const options = signals.flatMap(signal=>{
    const conversationId = signal.source==="chat" ? evidence.find(item=>item.id===signal.id)?.conversationId : undefined;
    const idea = projectIdea(tools,{...signal,conversationId},now.getTime());
    if (!idea) return [];
    return prepared(signal.id+" "+idea.name,signal.title,54,{...idea,label:idea.name+" · "+(signal.source==="chat"?"Recent chat":"Plan")},[signal.id])
      .map(row=>({...row,conversationId}));
  });
  const fromTasks = readings.flatMap(item=>{
    if (item.action!=="task" || !["googleTasks","todoist"].includes(item.source)) return [];
    const source = provider[item.source];
    const idea = projectIdea(tools,{...item,source:"task",summary:item.excerpt},now.getTime(),source);
    if (!idea) return [];
    return prepared([item.source,item.id,item.timestamp,idea.name].join("|"),item.title,54,
      {...idea,label:source+" · "+idea.name},[]);
  });
  return [...actions.slice(0,6), ...[...options,...fromTasks].slice(0,4)];
}
