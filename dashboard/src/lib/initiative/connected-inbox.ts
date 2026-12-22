import type { ConnectedAppProxyRequest } from "../connected-apps/types.ts";
import { sharesWorkTopic } from "../recommendations/connections.ts";
import { actionableText, decodeBytes, fileKind, FILE_LIMIT, passages, plain, readConnectedDocument,
  revisedText, safeText, visibleMail } from "./connected-reading.ts";

export type ReadApp = (slug: string, request: ConnectedAppProxyRequest & { method: "GET" }) => Promise<unknown>;
export type ConnectedSource = "gmail" | "outlook" | "outlookWeb" | "drive" | "github" | "calendar"
  | "slack" | "teams" | "googleTasks" | "todoist" | "outlookCalendar";
export interface Reading {
  source: ConnectedSource;
  id: string;
  title: string;
  timestamp: string;
  excerpt: string;
  previous?: string;
  files: Array<{ name: string; text: string }>;
  driveIds?: string[];
  action?: "review" | "assigned" | "failedCheck" | "comment" | "request" | "task";
  /** Local date only. A task's due date never reserves a time block. */
  due?: string;
  /** Private keys for joining references, never included in the writer input. */
  repoRefs?: string[];
  /** Preserve the ordinary card reader's preview boundary even after a
   * deeper read. Never substitute document text for an inbox snippet. */
  preview?: { text: string; names: string[]; sender?: string; calendar?: boolean };
  /** Set only for a provider event, never inferred from an email date. */
  end?: string;
}

export type Row = Record<string, unknown>;
export const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
export const rows = (value: unknown) => Array.isArray(value) ? value.map(row) : [];
export const appId = (id: unknown) => typeof id === "string" && /^[A-Za-z0-9_+=-]{1,1024}$/.test(id) ? id : "";

export async function collect<T, R>(items: readonly T[], read: (item: T) => Promise<R | undefined>, width = 3) {
  const values: R[] = [];
  for (let i = 0; i < items.length; i += width) {
    const group = await Promise.allSettled(items.slice(i, i + width).map(read));
    for (const result of group) if (result.status === "fulfilled" && result.value !== undefined) values.push(result.value);
  }
  return values;
}

/** Never fetch a URL found in a document. Only recover Google IDs and look
 * those up via the owner's own Drive connection if permission is enabled. */
export function driveReferences(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.slice(0, 160_000).matchAll(/https:\/\/(?:docs|drive)\.google\.com\/[^\s"'<>]+/giu)) {
    try {
      const url = new URL(match[0].replace(/&amp;/gi, "&"));
      const id = /^\/(?:document|presentation|spreadsheets|file)\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/|$)/.exec(url.pathname)?.[1] ??
        (url.pathname === "/open" ? url.searchParams.get("id") : null);
      if (id && /^[\w-]{12,128}$/.test(id)) ids.add(id);
      if (ids.size >= 3) break;
    } catch { /* malformed link */ }
  }
  return [...ids];
}

/** Only match an issue or pull request already returned by the GitHub
 * connection. A link in untrusted content never authorizes another request. */
export function repoReferences(text: string): string[] {
  const refs = new Set<string>();
  const pattern = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/([1-9]\d{0,8})(?=[\/?#\s"'<>|]|$)/giu;
  for (const match of text.slice(0,160_000).matchAll(pattern)) {
    refs.add(match[1].toLowerCase()+"#"+match[2]);
    if (refs.size >= 3) break;
  }
  return [...refs];
}

interface Attachment {
  name: string;
  size: number;
  content: () => Promise<unknown>;
}
interface Mail extends Reading { attachments: Attachment[] }

function partsOf(payload: Row, depth = 0, out: Row[] = []) {
  if (depth > 8 || out.length >= 80 || payload.mimeType === "message/rfc822") return out;
  out.push(payload);
  for (const child of rows(payload.parts).slice(0, 80)) partsOf(child, depth + 1, out);
  return out;
}

async function bodyOf(parts: Row[]) {
  for (const mime of ["text/plain", "text/html"]) {
    const part = parts.find(p => p.mimeType === mime && !p.filename && row(p.body).data);
    if (!part) continue;
    const bytes = decodeBytes(row(part.body).data, 512 * 1024);
    if (!bytes) continue;
    const raw = bytes.toString("utf8");
    const text = await visibleMail(raw, mime === "text/html");
    if (!text) return null;
    const html = parts.find(p => p.mimeType === "text/html" && !p.filename);
    const linkText = html && mime !== "text/html" ? decodeBytes(row(html.body).data, 512 * 1024)?.toString("utf8") : "";
    // The alternate HTML part can contain the real URL behind a visible
    // label. Apply the same exclusions for quotations and hidden content.
    const links = (mime==="text/html" ? await visibleMail(raw,true,true) : text) +
      (linkText ? "\n"+await visibleMail(linkText,true,true) : "");
    return { text, driveIds: driveReferences(links), repoRefs:repoReferences(links) };
  }
  return undefined;
}

const excluded = ["DRAFT", "SPAM", "TRASH", "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"];
const labels = (m: Row) => Array.isArray(m.labelIds) ? m.labelIds : [];

async function gmailThread(read: ReadApp, thread: string, since: number): Promise<Mail | undefined> {
  const result = row(await read("gmail", { method:"GET", endpoint: "/gmail/v1/users/me/threads/" + thread, query: {
    format:"full", fields:"messages(id,labelIds,internalDate,snippet,payload(headers,mimeType,filename,body,parts))",
  }}));
  const history = rows(result.messages).sort((a,b) => Number(b.internalDate) - Number(a.internalDate));
  const latest = history[0];
  // Read the latest turn, including sent mail. A reply, draft or withdrawal
  // is a reason to leave an earlier request alone, even if it is still unread.
  if (!latest || [...excluded, "SENT"].some(label => labels(latest).includes(label))) return;
  const id = appId(latest.id);
  const at = Number(latest.internalDate);
  if (!id || !Number.isFinite(at) || at < since || !safeText(String(latest.snippet ?? ""))) return;
  const payload = row(latest.payload);
  const subject = rows(payload.headers).find(h => String(h.name).toLowerCase() === "subject")?.value;
  if (typeof subject === "string" && !safeText(subject)) return;
  const title = plain(subject) || "Gmail message";
  const parts = partsOf(payload);
  const body = await bodyOf(parts);
  if (body === null) return;
  const excerpt = passages(body?.text || await visibleMail(String(latest.snippet ?? ""), false), title);
  const attachments: Attachment[] = parts.flatMap(part => {
    const name = typeof part.filename === "string" ? part.filename : "";
    const data = row(part.body);
    const key = appId(data.attachmentId);
    const size = Number(data.size);
    if (!fileKind(name) || !(size > 0 && size <= FILE_LIMIT) || (!key && !data.data)) return [];
    return [{ name, size, content: async () => data.data || row(await read("gmail", {
      method:"GET", endpoint:"/gmail/v1/users/me/messages/" + id + "/attachments/" + key, query:{ fields:"data,size" },
    })).data }];
  });
  const prior = history[1];
  let previous: string | undefined;
  if (prior && ![...excluded, "SENT"].some(label => labels(prior).includes(label)) && revisedText.test(title + " " + excerpt)) {
    const earlier = await bodyOf(partsOf(row(prior.payload)));
    if (earlier?.text) previous = passages(earlier.text, title, 480);
  }
  const sender = plain(rows(payload.headers).find(h => String(h.name).toLowerCase() === "from")?.value);
  const preview = { text:plain(latest.snippet,700), sender, names:attachments.map(file=>plain(file.name)).filter(Boolean),
    calendar:parts.some(p=>p.mimeType==="text/calendar" || /\.ics$/i.test(String(p.filename))) };
  return { source:"gmail", id, title, timestamp:new Date(at).toISOString(), excerpt, preview,
    previous, files:[], driveIds:body?.driveIds, repoRefs:body?.repoRefs, attachments };
}

async function gmail(read: ReadApp, now: number): Promise<Mail[]> {
  // Include archived instructions and revisions, not just what's still unread.
  const queries = [
    "newer_than:60d has:attachment {filename:pdf filename:docx filename:xlsx filename:pptx filename:csv filename:txt}",
    "newer_than:14d in:inbox category:primary",
    "newer_than:60d {category:reservations subject:itinerary subject:booking subject:reservation subject:boarding}",
    "newer_than:60d {filename:ics subject:deadline subject:rescheduled subject:registration subject:interview subject:invitation subject:appointment subject:updated subject:feedback subject:revised subject:gewijzigd has:drive}",
    "newer_than:14d in:inbox",
  ];
  const lists = await collect(queries, async query => rows(row(await read("gmail", {
    method:"GET", endpoint:"/gmail/v1/users/me/messages", query:{ q:query + " -in:sent -in:drafts -category:promotions -category:social",
      maxResults:6, fields:"messages(threadId)" },
  })).messages).slice(0, 6), 4);
  const threads = new Set<string>();
  for (let i = 0; i < 6; i++) for (const list of lists) {
    const id = appId(list[i]?.threadId);
    if (id) threads.add(id);
  }
  return collect([...threads].slice(0, 10), thread => gmailThread(read, thread, now - 60 * 86400_000), 5);
}

async function outlook(read: ReadApp, now: number): Promise<Mail[]> {
  const graph = (path: string, query?: ConnectedAppProxyRequest["query"]) =>
    read("microsoft-outlook", { method:"GET", endpoint:"/v1.0/me/" + path, query }).then(row);
  const [inbox, sent] = await Promise.all([
    graph("mailFolders/inbox/messages", { $top:8, $orderby:"receivedDateTime desc",
      $filter:"receivedDateTime ge " + new Date(now - 14 * 86400_000).toISOString(),
      $select:"id,conversationId,subject,receivedDateTime,body,bodyPreview,hasAttachments,isDraft" }),
    graph("mailFolders/sentitems/messages", { $top:25, $orderby:"sentDateTime desc",
      $select:"conversationId,sentDateTime" }).catch(() => ({} as Row)),
  ]);
  const seen = new Set<string>();
  const current = rows(inbox.value).slice(0, 8).sort((a,b) => Date.parse(String(b.receivedDateTime)) - Date.parse(String(a.receivedDateTime)))
    .filter(msg => {
      const key = appId(msg.conversationId) || appId(msg.id);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return !msg.isDraft && !rows(sent.value).some(reply => reply.conversationId && reply.conversationId === msg.conversationId &&
        Date.parse(String(reply.sentDateTime)) >= Date.parse(String(msg.receivedDateTime)));
    });
  return collect(current, async (msg): Promise<Mail | undefined> => {
    const id = appId(msg.id), title = plain(msg.subject);
    const body = row(msg.body);
    const raw = String(body.content ?? "");
    const html = String(body.contentType).toLowerCase() === "html";
    const text = await visibleMail(raw,html);
    if (!title || !id || !text || !Number.isFinite(Date.parse(String(msg.receivedDateTime)))) return;
    const path = "messages/" + encodeURIComponent(id) + "/attachments";
    const list = msg.hasAttachments ? await graph(path, { $top:8, $select:"id,name,size,isInline" }).catch(() => ({} as Row)) : {} as Row;
    const attachments = rows(list.value).flatMap(file => {
      const name = String(file.name ?? ""), key = appId(file.id), size = Number(file.size);
      if (!fileKind(name) || file.isInline || !key || !(size > 0 && size <= FILE_LIMIT)) return [];
      return [{ name, size, content:async () => (await graph(path + "/" + encodeURIComponent(key))).contentBytes }];
    });
    const links = html ? await visibleMail(raw,true,true) : text;
    return { source:"outlook", id, title, timestamp:String(msg.receivedDateTime), excerpt:passages(text, title),
      preview:{text:plain(msg.bodyPreview,700),names:attachments.map(file=>plain(file.name)).filter(Boolean)},
      files:[], driveIds:driveReferences(links), repoRefs:repoReferences(links), attachments };
  });
}

export async function readInbox(read: ReadApp, slugs: ReadonlySet<string>, now: number, hint: string): Promise<Reading[]> {
  const groups = await Promise.allSettled([slugs.has("gmail") ? gmail(read, now) : [], slugs.has("microsoft-outlook") ? outlook(read, now) : []]);
  const mail = groups.flatMap(group => group.status === "fulfilled" ? group.value : []);
  // Rank locally before spending the download budget. Never put the owner's
  // appointment titles, chat text or private project names into provider queries.
  const relevant = (title: string, summary = "", attachmentNames?: string[]) => Boolean(hint) &&
    sharesWorkTopic({title,summary,attachmentNames},{title:hint,summary:""});
  const scores = new Map(mail.map(m => {
    m.attachments.sort((a,b) => Number(relevant(b.name)) - Number(relevant(a.name)));
    const match = relevant(m.title,m.excerpt,m.attachments.map(f=>f.name));
    const text = m.title + " " + m.excerpt;
    return [m, (match ? 4 : 0) + Number(actionableText.test(text)) +
      Number(revisedText.test(text)) + Number(Date.parse(m.timestamp) >= now - 3*86400_000)] as const;
  }));
  mail.sort((a,b) => scores.get(b)! - scores.get(a)! || b.timestamp.localeCompare(a.timestamp));
  // One attachment per message first. Don't let a single bulky thread take every slot.
  const files = [0,1].flatMap(index => mail.flatMap(m => m.attachments[index] ? [{ m, file:m.attachments[index] }] : []));
  let budget = 10 * 1024 * 1024;
  const selected = files.filter(({file}) => {
    if (file.size > budget) return false;
    budget -= file.size;
    return true;
  }).slice(0, 5);
  const results = await collect(selected, async ({m, file}) => {
    const bytes = decodeBytes(await file.content(), Math.min(FILE_LIMIT, file.size));
    if (!bytes) return;
    const text = await readConnectedDocument(file.name, bytes, hint + " " + m.title);
    if (text) return { m, name:plain(file.name, 180), text };
  }, 2);
  for (const {m,name,text} of results) m.files.push({ name, text });
  // Keep the content loaders and provider handles inside this read.
  return mail.map(({ source, id, title, timestamp, excerpt, previous, files, driveIds, repoRefs, preview }) =>
    ({ source, id, title, timestamp, excerpt, previous, files, driveIds, repoRefs, preview }))
    .filter(item => item.excerpt || item.files.length || item.driveIds?.length);
}
