// Home cards use bounded facts rather than copying the message or a booking
// reference into the composer. Never infer payment, check-in or submission.
import type { ConnectedLead } from "../initiative/connected-opportunities.ts";
import { provider } from "../initiative/connected-context.ts";
import { subjectName } from "../initiative/connected-tools.ts";
import { localDay } from "../initiative/gate.ts";
import { mentionsEventDate, travelBooking } from "./planning-context.ts";
import type { RecommendationEvidence } from "./types.ts";

type RecordView = ConnectedLead["record"];
const day = 86_400_000;

function mentionsUpcomingDate(mail:RecommendationEvidence, now:Date) {
  for(let offset=0;offset<=14;offset++) {
    const start=localDay(new Date(now.getFullYear(),now.getMonth(),now.getDate()+offset));
    if (mentionsEventDate(mail,{id:"day",source:"calendar",title:"",summary:"",calendar:{kind:"event",start,end:start}})) return true;
  }
  return false;
}

export function mailDecision(record:RecordView, now:Date) {
  const {source,title,latest,documents,related}=record;
  if (source!==provider.gmail && source!==provider.outlook) return;
  const stamp = new Date(record.when);
  const recent = now.getTime()-stamp.getTime() <= 3*day;
  const date = stamp.toLocaleDateString("en-US",{month:"short",day:"numeric"});
  const text = [latest,...documents.map(doc=>doc.text)].join(" ");
  const mail:RecommendationEvidence={id:"mail",source:source===provider.gmail?"gmail":"outlook",title,summary:text};
  const calendar = related.find(r=>r.source==="calendar");
  const chat = related.find(r=>r.source==="chat" && r.summary.includes("Last asked:") &&
    Date.parse(r.timestamp??"")>=now.getTime()-7*day && subjectName(r.title));
  if (travelBooking(mail)) {
    if (/\b(?:cancelled|canceled|refund|expired|already travelled|after your trip|how was your flight)\b/i.test(title+" "+text)) return;
    if (!calendar && (!documents.length && !chat || !mentionsUpcomingDate(mail,now))) return;
    const topic = calendar && subjectName(calendar.title);
    const focus = /\b(?:check[- ]?in|boarding pass|bag drop)\b/i.test(text) ? "check-in and boarding" :
      /\b(?:luggage|baggage|carry.on|cabin bag)\b/i.test(text) ? "baggage" :
      /\b(?:valid until|valid from|ticket valid|validity)\b/i.test(text) ? "ticket validity" : undefined;
    if (!focus) return;
    const target = topic ? "my calendar entry for “"+topic+"”" : "the travel dates in the itinerary";
    const instruction = focus==="baggage" ? "Which bags are included and which would cost extra?" :
      focus==="ticket validity" ? "Which journeys and times does the ticket actually cover?" :
        "Which cutoffs apply to my route, and what proof of check-in should I look for?";
    const opening = topic ? `You have “${topic}” on your calendar.` : "You received travel details in "+source+".";
    return {prompt:`Check the booking I received in ${source} on ${date} against ${target}. ${instruction}`,
      reason:`${opening} The message mentions ${focus}.`,priority:calendar?73:63,context:calendar};
  }
  if (!recent) return;
  const reference = subjectName(title);
  if (!reference) return;
  if (documents.length && /\b(?:sign and return|return the signed|signature required|complete and return|fill (?:in|out) the (?:attached )?form)\b/i.test(text)) {
    return {prompt:`Check the attachment in “${reference}” in ${source}. Which fields need my input, what must accompany it, and when is it due?`,
      reason:`The ${date} message in ${source} mentions a signature or a form. I can flag the parts that need your input.`,priority:71};
  }
  if (documents.length && /\b(?:return(?:s)? (?:period|window)|return (?:it |items? )?within|right of withdrawal|warranty period)\b/i.test(text)) {
    return {prompt:`Check the ${date} document in ${source} for the return or warranty period. What starts the clock, which exceptions apply, and what proof would I need?`,
      reason:`The document you received on ${date} mentions a return or warranty period. The start date affects when it expires.`,priority:60};
  }
  if (!chat || !/\b(?:can you|could you|please (?:review|confirm|provide|send|respond|reply|choose)|must|due by|deadline|action required|before \d)\b/i.test(latest)) return;
  const subject = subjectName(chat.title);
  if (/\b(?:thanks for your|already (?:paid|completed|received)|no reply|do not reply|automated notification|unsubscribe)\b/i.test(latest)) return;
  return {prompt:`Compare the ${date} request in ${source} with our chat about “${subject}”. What have we already covered, and which details still need an answer?`,
    reason:`You recently asked about “${subject}”. A message in ${source} may affect the next step.`,
    priority:69,context:chat};
}

export function teamDecision(record:RecordView) {
  const {source,action,related}=record;
  const work = action==="task" ? {source,title:record.title,summary:record.latest} :
    related.find(r=>["task",provider.googleTasks,provider.todoist].includes(r.source));
  const message = action==="request" ? {source,summary:record.latest} :
    related.find(r=>r.source===provider.slack || r.source===provider.teams);
  if (!work || !message) return;
  const title=subjectName(work.title);
  if (!title) return;
  const plan=work.source==="task" ? "Plan" : work.source;
  const request = message.source===provider.teams ? "Teams preview" : "Slack request";
  const reason=`You have “${title}” in ${plan}. A ${request} mentions the same work.`;
  const next=record.possibleOffer ? `Then ${record.possibleOffer}.` :
    "Draft a reply that separates what’s agreed from what still needs a decision.";
  return {
    label:[plan,message.source,record.offerApp].filter(Boolean).join(" · "), title,reason,
    prompt:`Check the full ${message.source===provider.teams?"Teams message":"Slack request"} against “${title}” in ${plan}. ${next}`,
    priority:71,
  };
}
