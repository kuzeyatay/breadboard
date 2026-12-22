import type { InitiativeSettings } from "./gate.ts";
import { sourceEnabled } from "./gate.ts";
import { sharesWorkTopic } from "../recommendations/connections.ts";
import { appId, collect, readInbox, row, rows, type ReadApp, type Reading, type Row } from "./connected-inbox.ts";
import { decodeBytes, fileKind, FILE_LIMIT, passages, plain, readConnectedDocument, safeText } from "./connected-reading.ts";
import { readConnectedAgenda } from "./connected-agenda.ts";
import { driveFeedback, failedChecks } from "./connected-reviews.ts";

const DAY = 86_400_000;
const driveId = (id: unknown) => typeof id === "string" && /^[\w-]{12,128}$/.test(id) ? id : "";
const fileFields = "id,name,mimeType,modifiedTime,size,trashed,capabilities(canDownload)";
const exportsFor: Record<string, [string, string]> = {
  "application/vnd.google-apps.document": ["text/plain", "txt"],
  "application/vnd.google-apps.presentation": ["text/plain", "txt"],
  "application/vnd.google-apps.spreadsheet": ["text/csv", "csv"],
};

async function readFile(read: ReadApp, info: Row, hint: string) {
  const id = driveId(info.id);
  const title = plain(info.name);
  const kind = fileKind(title);
  const format = Object.hasOwn(exportsFor, String(info.mimeType)) ? exportsFor[String(info.mimeType)] : undefined;
  if (!id || !title || info.trashed || row(info.capabilities).canDownload === false ||
      Number(info.size) > FILE_LIMIT || (!format && (!kind || !(Number(info.size) > 0)))) return;
  const data = await read("googledrive", { method:"GET", endpoint:"/drive/v3/files/" + id + (format ? "/export" : ""),
    query:format ? { mimeType:format[0] } : { alt:"media", supportsAllDrives:true } });
  // Some brokers return a storage URL instead of bytes. Do not follow it.
  if (typeof data === "string" && /^https?:\/\/\S+$/i.test(data.trim())) return;
  const bytes = Buffer.isBuffer(data) ? data :
    (format || ["txt","md","csv","tsv"].includes(kind)) && typeof data === "string" ? Buffer.from(data, "utf8") :
    decodeBytes(typeof data === "string" ? data : row(data).data, FILE_LIMIT);
  if (!bytes) return;
  const text = await readConnectedDocument(format ? "export." + format[1] : title, bytes, hint);
  if (!text) return;
  return { name:title, text };
}

async function eventFiles(read: ReadApp, now: number): Promise<Reading[]> {
  const list = row(await read("google-calendar", { method:"GET", endpoint:"/calendar/v3/calendars/primary/events",
    query:{ timeMin:new Date(now).toISOString(), timeMax:new Date(now + 7 * DAY).toISOString(), maxResults:40,
      singleEvents:true, orderBy:"startTime", fields:"items(id,status,summary,location,start,end,attachments(fileId))" } }));
  return rows(list.items).slice(0,40).flatMap((event): Reading[] => {
    const title = plain(event.summary);
    const start = row(event.start), finish = row(event.end);
    const timestamp = String(start.dateTime || start.date || "");
    const end = String(finish.dateTime || finish.date || "");
    const driveIds = rows(event.attachments).map(a => driveId(a.fileId)).filter(Boolean).slice(0, 3);
    if (!title || !driveIds.length || event.status === "cancelled" || !Number.isFinite(Date.parse(timestamp)) ||
        !Number.isFinite(Date.parse(end)) || Date.parse(end) <= now) return [];
    return [{ source:"calendar", id:appId(event.id), title, timestamp, end, files:[], driveIds,
      excerpt:[timestamp, end, plain(event.location)].filter(Boolean).join(" · ") }];
  });
}

async function enrichDrive(read: ReadApp, parents: Reading[], now: number, hint: string): Promise<Reading[]> {
  const links = [...new Set(parents.flatMap(p => p.driveIds ?? []).filter(driveId))].slice(0,5);
  const recent = read("googledrive", { method:"GET", endpoint:"/drive/v3/files", query:{
    q:`trashed = false and sharedWithMe and modifiedTime > '${new Date(now - 14 * DAY).toISOString()}'`,
    pageSize:8, orderBy:"modifiedTime desc", fields:`files(${fileFields})`,
  }}).then(value => rows(row(value).files)).catch(() => []);
  const linked = await collect(links, async id => {
    const data = row(await read("googledrive", { method:"GET", endpoint:"/drive/v3/files/" + id,
      query:{fields:fileFields, supportsAllDrives:true} }));
    if (data.id === id) return data;
  });
  const available = new Map<string, Row>();
  const sameTopic = (info: Row) => Boolean(hint) &&
    sharesWorkTopic({title:plain(info.name),summary:""},{title:hint,summary:""});
  const shared = (await recent).slice(0,8).sort((a,b) => Number(sameTopic(b)) - Number(sameTopic(a)));
  for (const info of [...linked, ...shared]) {
    const id = driveId(info.id);
    const name = plain(info.name);
    if (!id || !name || (!fileKind(name) && !Object.hasOwn(exportsFor, String(info.mimeType)))) continue;
    if (!available.has(id)) available.set(id, info);
  }
  // Prefer documents actually attached to a calendar event or referenced by
  // its email. The link proves identity; similarity of titles does not.
  const selected = [...available.values()].slice(0,5);
  const [comments,extracted] = await Promise.all([
    driveFeedback(read,selected,now).catch(() => []),
    collect(selected, async info => {
      const file = await readFile(read, info, hint);
      if (file) return { info, file };
    }, 2),
  ]);
  const standalone: Reading[] = [];
  for (const {info, file} of extracted) {
    const id = driveId(info.id);
    // Keep a comment with the file it refers to, even when the comment
    // outranks the email. Never attach text by matching filenames alone.
    const related = [...parents,...comments].filter(p => p.driveIds?.includes(id));
    const date = String(info.modifiedTime ?? "");
    const caption = `Google Drive · ${file.name}${Number.isFinite(Date.parse(date)) ? " (modified " + date.slice(0,10) + ")" : ""}`;
    for (const parent of related) parent.files.push({ name:caption, text:file.text });
    if (!related.length && Number.isFinite(Date.parse(date)) && Date.parse(date) >= now - 14 * DAY) {
      standalone.push({ source:"drive", id, title:file.name, timestamp:date, excerpt:file.text, files:[] });
    }
  }
  return [...comments, ...standalone];
}

async function github(read: ReadApp, now: number): Promise<Reading[]> {
  const requests = async () => {
    const login = String(row(await read("github",{ method:"GET", endpoint:"/user" })).login ?? "");
    if (!/^[\w-]{1,39}$/.test(login)) return [];
    return rows(row(await read("github",{ method:"GET", endpoint:"/search/issues", query:{
      q:"is:pr is:open archived:false review-requested:" + login, per_page:4, sort:"updated", order:"desc",
    }})).items).map(item => ({ item, review:true }));
  };
  const [reviews, assigned] = await Promise.all([
    requests().catch(() => []),
    read("github",{ method:"GET", endpoint:"/issues", query:{ filter:"assigned",state:"open",sort:"updated",per_page:6 } })
      .then(data => rows(data).map(item => ({ item, review:false }))).catch(() => []),
  ]);
  const seen = new Set<string>();
  const entries = [...reviews.slice(0,4), ...assigned.slice(0,6)].flatMap(({item,review}) => {
    const repo = /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)$/.exec(String(item.repository_url))?.[1];
    const title = plain(item.title);
    const number = Number(item.number);
    const at = Date.parse(String(item.updated_at));
    const body = String(item.body || "").slice(0, 12_000);
    if (!repo || repo.split("/").some(part => /^\.+$/.test(part)) || !title || !Number.isSafeInteger(number) || number < 1 ||
        item.state !== "open" || item.draft || !Number.isFinite(at) || at < now - 14 * DAY || !safeText(body)) return [];
    const id = repo + "#" + number;
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, repo, number, title, body, at, review }];
  });
  return collect(entries.slice(0,5), async ({id, repo, number, title, body, at, review}): Promise<Reading> => {
    let changes = "";
    if (review) {
      const files = await read("github",{ method:"GET", endpoint:`/repos/${repo}/pulls/${number}/files`, query:{per_page:8} })
        .then(rows).catch(() => []);
      const names = files.map(file => plain(file.filename, 125)).filter(Boolean).slice(0, 5);
      if (names.length) changes = "Files in this review: " + names.join(", ") + ".";
    }
    const assignment = review ? "Your review is requested on this open pull request." : "This open issue is assigned to you.";
    return { source:"github", id, title:`${id} · ${title}`, timestamp:new Date(at).toISOString(), files:[],
      excerpt:[assignment, passages(body, title, 650), changes].filter(Boolean).join(" "), action:review ? "review" : "assigned" };
  });
}

function outlookPreviews(input: unknown, now: number): Reading[] {
  return rows(row(input).rows).slice(0,8).flatMap(preview => {
    const text = plain(preview.text,800);
    const date = String(preview.received ?? "");
    // Never invent a date for an inbox row. A time alone, a relative label
    // and ambiguous numeric dates are insufficient to establish recency.
    if (!text || !/\b20\d\d\b|^20\d\d-\d\d-\d\dT/.test(date) || !/\d:\d\d/.test(date) || date.includes("/")) return [];
    const received = Date.parse(date);
    if (!Number.isFinite(received) || received > now + 60_000 || now - received > 3 * DAY) return [];
    return [{source:"outlookWeb" as const, id:"preview-" + received, title:"Outlook inbox preview",
      timestamp:new Date(received).toISOString(), excerpt:text, files:[]}];
  });
}

/** Provider reads are scoped to this account and to the relevant switches.
 * Each failing or disconnected service degrades independently. */
export async function readConnectedWork(access: { read: ReadApp; slugs: ReadonlySet<string>; outlookInbox?: () => Promise<unknown> },
  sources: InitiativeSettings["sources"], now: number, hint = ""): Promise<Reading[]> {
  const { slugs, read } = access;
  const drive = sourceEnabled(sources,"drive") && slugs.has("googledrive");
  const git = sourceEnabled(sources,"github") && slugs.has("github");
  const [mail, events, changes, previews, agenda, checks] = await Promise.all([
    sourceEnabled(sources,"mailFiles") ? readInbox(read, slugs, now, hint).catch(() => []) : [],
    drive && sources.calendar !== false && slugs.has("google-calendar") ? eventFiles(read, now).catch(() => []) : [],
    git ? github(read, now).catch(() => []) : [],
    sourceEnabled(sources,"outlookWeb") && !slugs.has("microsoft-outlook") && access.outlookInbox
      ? access.outlookInbox().then(value => outlookPreviews(value,now)).catch(() => []) : [],
    readConnectedAgenda(read,slugs,sources,now).catch(()=>[]),
    git ? failedChecks(read,now).catch(()=>[]) : [],
  ]);
  const shared = drive ? await enrichDrive(read, [...events, ...mail, ...agenda], now, hint).catch(() => []) : [];
  return [...mail, ...events.filter(event => event.files.length), ...shared, ...changes, ...previews, ...agenda, ...checks];
}
