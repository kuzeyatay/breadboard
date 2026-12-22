import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { sharesWorkTopic } from "../recommendations/connections.ts";
import { topicWords } from "../recommendations/planning-context.ts";
import { plain, safeText } from "./connected-reading.ts";
import type { Reading } from "./connected-inbox.ts";
import type { Signal } from "./engine.ts";

export const provider = {
  gmail:"Gmail", outlook:"Outlook", outlookWeb:"Outlook preview", calendar:"Google Calendar", drive:"Google Drive", github:"GitHub",
  googleTasks:"Google Tasks", todoist:"Todoist", outlookCalendar:"Outlook Calendar", slack:"Slack", teams:"Teams preview",
};
export const isAppointment = (item: Reading) => item.source === "calendar" || item.source === "outlookCalendar";

/** Only filenames the owner can already see outside isolated gardens. A name
 * can locate a draft for comparison, never establish its contents. */
export function gardenDrafts(db: Database.Database, userId: number, now: Date): Signal[] {
  try {
    const files = db.prepare(`SELECT f.id,f.path,f.updated_at,g.name FROM garden_files f
      JOIN clusters g ON g.id=f.cluster_id AND g.user_id=f.owner_id
      WHERE f.owner_id=? AND f.deleted_at IS NULL AND f.kind='file' AND f.size>0
        AND COALESCE(g.memory_scope,'')<>'garden_only'
        AND datetime(f.updated_at) BETWEEN datetime(?,'-30 days') AND datetime(?)
      ORDER BY datetime(f.updated_at) DESC, f.id LIMIT 40`).all(userId,now.toISOString(),now.toISOString()) as
      Array<{id:string;path:string;updated_at:string;name:string}>;
    return files.flatMap(file=>{
      const name = plain(file.path.split(/[\\/]/).at(-1),110);
      const garden = plain(file.name,70);
      if (!name || !garden || !/\.(?:docx|pdf|md|pptx|xlsx|csv|tex|ipynb|txt)$/i.test(name)) return [];
      return [{id:"draft:"+createHash("sha256").update(String(file.id)).digest("hex").slice(0,16),
        source:"garden file", title:name, timestamp:file.updated_at,
        summary:`Filename in the ${garden} Garden. Contents and submission status unknown.`}];
    });
  } catch { return []; }
}

function sameDocument(a: Reading,b: Reading) {
  return a.driveIds?.some(id=>b.driveIds?.includes(id) || b.source === "drive" && b.id === id) ||
    b.driveIds?.some(id=>a.source === "drive" && a.id === id);
}

const weak = new Set("team meeting check report review room session request feedback your their class draft presentation example instructions agenda proposal revision please calendar update project file code about".split(" "));
/** A course code identifies the course but cannot override an explicit
 * assignment number or group. Ignore room numbers, versions and times. */
export function conflictingWork(a:string,b:string) {
  const refs = (text:string) => {
    const groups = new Map<string,Set<string>>();
    for (const [,kind,value] of text.toLowerCase().replace(/_/g," ").matchAll(
      /\b(assignment|opdracht|lab|practicum|week|exercise|problem set|tutorial|session|group|groep|team)\s*[-#:]?\s*(\d{1,3}[a-z]?|[a-z])\b(?![:.]\d)/g)) {
      if (value.length===1 && /[a-z]/.test(value) && !["group","groep","team"].includes(kind)) continue;
      const key = kind==="groep" ? "group" : kind==="opdracht" ? "assignment" : kind==="practicum" ? "lab" : kind;
      const items=groups.get(key) ?? new Set<string>();
      items.add(value.replace(/^0+(?=\d)/,""));
      groups.set(key,items);
    }
    return groups;
  };
  const left=refs(a);
  if (!left.size) return false;
  for (const [kind,values] of refs(b)) {
    const other=left.get(kind);
    if (other && ![...values].some(value=>other.has(value))) return true;
  }
  return false;
}

export function workTitle(item:Reading) {
  return [item.title,...item.files.map(f=>f.name),item.action==="request"?item.excerpt:""].join(" ");
}

function strongLink(a: Reading,b: Reading) {
  if (sameDocument(a,b) || (a.source === "github" && b.repoRefs?.includes(a.id.toLowerCase())) ||
      (b.source === "github" && a.repoRefs?.includes(b.id.toLowerCase()))) return true;
  if (a.source === b.source || isAppointment(a) || isAppointment(b)) return false;
  // Topic hints alone should not join two unrelated private records. Require
  // a distinctive code or two shared terms, as well as an action to resolve.
  if (!a.action && !b.action) return false;
  if (conflictingWork(workTitle(a),workTitle(b))) return false;
  const terms = (item: Reading) => topicWords(workTitle(item))
    .filter(word => word.length>=4 && !weak.has(word) && !/^\d+$/.test(word));
  const other = new Set(terms(b));
  const matches = [...new Set(terms(a).filter(word=>other.has(word)))];
  return (matches.some(word=>/\d/.test(word) && /\p{L}/u.test(word)) || matches.length >= 2) &&
    sharesWorkTopic({title:a.title,summary:a.excerpt},{title:b.title,summary:b.excerpt});
}

export function asCalendarSignal(event: Reading): Signal {
  const local = (stamp: string) => {
    const date = new Date(stamp);
    return Number.isFinite(date.getTime()) ? [date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-")+
      " "+String(date.getHours()).padStart(2,"0")+":"+String(date.getMinutes()).padStart(2,"0") : "";
  };
  return {id:event.id,source:"calendar",title:event.title,timestamp:event.timestamp,
    summary:[provider[event.source],local(event.timestamp),event.end && local(event.end),event.excerpt].filter(Boolean).join(" · ")};
}

export function linkedRecords(item: Reading, items: Reading[], now: number) {
  if (item.source === "outlookWeb") return [];
  return items.filter(other=>other!==item && !isAppointment(other) && other.source!=="outlookWeb" &&
    Date.parse(other.timestamp) <= now + 60_000 && Date.parse(other.timestamp) >= now-14*86400_000 &&
    safeText(other.title+" "+other.excerpt) && strongLink(item,other))
    .sort((a,b)=>Number(!!b.action)-Number(!!a.action) || b.timestamp.localeCompare(a.timestamp)).slice(0,2)
    .map(peer=>({peer, observation:{
      source:provider[peer.source],title:plain(peer.title),timestamp:peer.timestamp,summary:plain(peer.excerpt,500),
    }}));
}
