// Optional personal queues. Read only the current head of a direct exchange.
// No channel history, read receipts, remote search terms or write permissions.
import { appId, collect, driveReferences, repoReferences, row, rows, type ReadApp, type Reading, type Row } from "./connected-inbox.ts";
import { actionableText, passages, plain, revisedText, safeText, visibleMail } from "./connected-reading.ts";
import { localDay, sourceEnabled, type InitiativeSettings } from "./gate.ts";

const DAY = 86_400_000;
const recent = (at: number, now: number, days: number) => Number.isFinite(at) && at <= now + 60_000 && at >= now - days * DAY;
const request = /\b(?:please|can you|could you|would you|will you|need you to|your (?:input|review|approval)|kun je|kan je|wil je|graag)\b/i;

function direct(source: "slack" | "teams", id: string, text: string, at: number, now: number, raw = text): Reading | undefined {
  if (!id || !recent(at,now,3) || !safeText(text) || (!request.test(text) && !revisedText.test(text))) return;
  const excerpt = plain(text, 760);
  if (!excerpt || /\b(?:unsubscribe|automatic reply|out of office|bot notification|verification|sign in)\b/i.test(excerpt)) return;
  return { source, id, action:"request", title:source === "teams" ? "Teams direct message preview" : "Slack direct message",
    excerpt, timestamp:new Date(at).toISOString(), files:[], driveIds:driveReferences(raw), repoRefs:repoReferences(raw) };
}

async function slack(read: ReadApp, now: number): Promise<Reading[]> {
  const list = row(await read("slack", {method:"GET",endpoint:"/conversations.list",
    query:{types:"im",exclude_archived:true,limit:30}}));
  if (list.ok !== true) return [];
  const rooms = rows(list.channels).filter(room => room.is_im && !room.is_archived && room.is_open !== false &&
    /^D[A-Z0-9]+$/.test(appId(room.id)) && appId(room.user) && room.user !== "USLACKBOT");
  // Rotate without walking an entire workspace. Some grants allow just one
  // history request per minute. Always check the latest head before delivery.
  if (!rooms.length) return [];
  const room = rooms[Math.floor(now / DAY) % rooms.length];
  const history = row(await read("slack",{method:"GET",endpoint:"/conversations.history",
    query:{channel:String(room.id),limit:1,oldest:String(Math.floor((now-3*DAY)/1000))}}));
  const last = rows(history.messages)[0];
  if (!history.ok || !last || last.user !== room.user || last.type !== "message" || last.bot_id || last.subtype ||
      last.thread_ts || Number(last.reply_count) > 0 || !last.text) return [];
  const raw = String(last.text);
  const item = direct("slack",String(room.id),raw.replace(/<[^>]+>/g," "),Number(last.ts)*1000,now,raw);
  return item ? [item] : [];
}

async function teams(read: ReadApp, now: number) {
  const graph = (path: string, query: Record<string, string | number>) =>
    read("microsoft-teams",{method:"GET",endpoint:"/v1.0/me"+path,query}).then(row);
  const [me, list] = await Promise.all([graph("",{$select:"id"}),graph("/chats",{
    $top:10, $expand:"lastMessagePreview", $orderby:"lastMessagePreview/createdDateTime desc",
  })]);
  if (!appId(me.id)) return [];
  return collect(rows(list.value).slice(0,10), async chat => {
    const m = row(chat.lastMessagePreview), from = row(row(m.from).user);
    if (chat.chatType !== "oneOnOne" || chat.isHiddenForAllMembers || m.isDeleted || m.messageType !== "message" ||
        !appId(from.id) || from.id === me.id || !appId(m.id)) return;
    const body = row(m.body), raw = String(body.content ?? "");
    const text = await visibleMail(raw, body.contentType === "html");
    if (text) return direct("teams",String(m.id),text,Date.parse(String(m.createdDateTime)),now,
      body.contentType === "html" ? await visibleMail(raw,true,true) : text);
  });
}

function task(item: Row, source: "googleTasks" | "todoist", now: number, me?: string): Reading | undefined {
  const google = source === "googleTasks";
  const id = appId(item.id), title = plain(google ? item.title : item.content, 150);
  const description = String((google ? item.notes : item.description) ?? "");
  if (!title || !id || !safeText(description) || item.deleted || item.hidden || item.completed || item.is_deleted ||
      item.checked || item.is_completed || item.completed_at || (google && item.status !== "needsAction")) return;
  const responsible = item.responsible_uid ?? item.assignee_id;
  if (!google && (responsible ? String(responsible) !== me : String(item.user_id ?? item.creator_id) !== me)) return;
  const when = Date.parse(String(google ? item.updated : item.updated_at || item.added_at || item.created_at));
  const date = String(google ? item.due : row(item.due).date).slice(0,10);
  const due = /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) ? date : undefined;
  if (!Number.isFinite(when) || when > now + 60_000 || (due && due < localDay(new Date(now))) ||
      (!recent(when,now,7) && (!due || due > localDay(new Date(now + 7*DAY))))) return;
  const text = passages(description,title,500);
  return { source, id, title, action:"task", timestamp:new Date(when).toISOString(), due,
    excerpt:[due ? "Due date on the open task is "+due+"." : "This task is open.",text].filter(Boolean).join(" "),
    files:[], driveIds:driveReferences(description), repoRefs:repoReferences(description) };
}

async function googleTasks(read: ReadApp, slug: string, now: number) {
  const list = row(await read(slug, {method:"GET",endpoint:"/tasks/v1/users/@me/lists",
    query:{maxResults:6, fields:"items(id,updated)"}}));
  const groups = await collect(rows(list.items).filter(item=>appId(item.id))
    .sort((a,b)=>String(b.updated).localeCompare(String(a.updated))).slice(0,3), async item => {
    const data = row(await read(slug,{method:"GET",endpoint:"/tasks/v1/lists/"+encodeURIComponent(String(item.id))+"/tasks",
      query:{showCompleted:false,showDeleted:false,showHidden:false,maxResults:30,fields:"items(id,title,status,notes,due,updated,deleted,hidden)"}}));
    return rows(data.items).slice(0,30).flatMap(entry=>task(entry,"googleTasks",now) ?? []);
  });
  return groups.flat().sort((a,b)=>(a.due ?? "~").localeCompare(b.due ?? "~") || b.timestamp.localeCompare(a.timestamp)).slice(0,10);
}

async function todoist(read: ReadApp, now: number) {
  const [profile, data] = await Promise.all([
    read("todoist",{method:"GET",endpoint:"/api/v1/user"}).then(row),
    read("todoist",{method:"GET",endpoint:"/api/v1/tasks",query:{limit:40}}).then(row),
  ]);
  const me = appId(String(profile.id ?? ""));
  if (!me) return [];
  return rows(data.results).slice(0,40).flatMap(t=>task(t,"todoist",now,me) ?? [])
    .sort((a,b)=>(a.due ?? "~").localeCompare(b.due ?? "~") || b.timestamp.localeCompare(a.timestamp)).slice(0,10);
}

function instant(value: unknown) {
  const {dateTime,timeZone} = row(value);
  if (typeof dateTime !== "string") return NaN;
  if (/(?:Z|[+-]\d\d:\d\d)$/i.test(dateTime)) return Date.parse(dateTime);
  return timeZone === "UTC" ? Date.parse(dateTime+"Z") : NaN;
}

async function outlookCalendar(read: ReadApp, now: number): Promise<Reading[]> {
  const data = row(await read("microsoft-outlook-calendar",{method:"GET",endpoint:"/v1.0/me/calendarView",query:{
    startDateTime:new Date(now).toISOString(),endDateTime:new Date(now+7*DAY).toISOString(),
    $top:40, $orderby:"start/dateTime", $select:"id,subject,start,end,location,isAllDay,isCancelled,responseStatus,showAs,bodyPreview,sensitivity",
  }}));
  return rows(data.value).slice(0,40).flatMap((e): Reading[] => {
    const id = appId(e.id), title = plain(e.subject), start = instant(e.start), end = instant(e.end);
    if (!id || !title || e.isAllDay || e.isCancelled || e.showAs === "free" || row(e.responseStatus).response === "declined" ||
        (e.sensitivity && e.sensitivity !== "normal") || !(start > now && start <= now+7*DAY && end > start)) return [];
    const detail = plain(e.bodyPreview,500);
    const location = plain(row(e.location).displayName,100);
    return [{source:"outlookCalendar",id,title,timestamp:new Date(start).toISOString(),end:new Date(end).toISOString(),
      excerpt:[location, actionableText.test(detail) && detail].filter(Boolean).join(". "),files:[]}];
  });
}

export async function readConnectedAgenda(read: ReadApp, slugs: ReadonlySet<string>,
  sources: InitiativeSettings["sources"], now: number): Promise<Reading[]> {
  const reads: Promise<Reading[]>[] = [];
  if (sourceEnabled(sources,"teamMessages")) {
    if (slugs.has("slack")) reads.push(slack(read,now));
    if (slugs.has("microsoft-teams")) reads.push(teams(read,now));
  }
  if (sourceEnabled(sources,"connectedTasks")) {
    const google = ["googletasks","google-tasks"].find(slug=>slugs.has(slug));
    if (google) reads.push(googleTasks(read,google,now));
    if (slugs.has("todoist")) reads.push(todoist(read,now));
  }
  if (sourceEnabled(sources,"outlookCalendar") && slugs.has("microsoft-outlook-calendar")) reads.push(outlookCalendar(read,now));
  return (await Promise.allSettled(reads)).flatMap(result=>result.status==="fulfilled"?result.value:[]);
}
