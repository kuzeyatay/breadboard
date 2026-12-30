import type { Item } from "../types";
import { compareTimestamps } from "./time.ts";
import { isGardenWorkbook } from "./workbook.ts";

export const displayName = (item: Item) => item.title || (item.kind === "note"
  ? item.name.replace(/\.md$/i, "").replace(/-\d{12,}$/, "").replace(/[-_]+/g, " ") : item.name);

export function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const unit = Math.min(3, Math.floor(Math.log2(bytes) / 10));
  return Number((bytes / 1024 ** unit).toFixed(1)) + " " + ["B", "KB", "MB", "GB"][unit];
}

export function when(iso?: string | null) {
  if (!iso) return "";
  const date = new Date(iso.includes("T") ? iso : iso.replace(" ", "T") + "Z");
  if (!Number.isFinite(date.getTime())) return "";
  const elapsed = Date.now() - date.getTime();
  if (elapsed >= 0 && elapsed < 60_000) return "Just now";
  if (elapsed >= 0 && elapsed < 3600_000) return Math.floor(elapsed / 60_000) + "m ago";
  if (elapsed >= 0 && elapsed < 86400_000) return Math.floor(elapsed / 3600_000) + "h ago";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });
}

export function matches(query: string, text: string) {
  if (!query.trim()) return true;
  const target = text.toLocaleLowerCase();
  return query.trim().toLocaleLowerCase().split(/\s+/).every(piece => target.includes(piece));
}

const sorter = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export function folderItems(all: Item[], folder: string, query: string, filter: string, recent: boolean) {
  const prefix = folder ? folder + "/" : "";
  const rows = new Map<string, Item>();
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  for (const item of all) {
    if (!item.path.startsWith(prefix)) continue;
    const note=item.kind==="note" && !item.snapshots && !item.webUrl && !isGardenWorkbook(item);
    if (filter === "Notes" && !note) continue;
    if (filter === "Files" && (note || item.kind === "folder")) continue;
    if (terms.length) {
      const candidate = (item.path + " " + displayName(item)).toLocaleLowerCase();
      if (!terms.every(term => candidate.includes(term))) continue;
    }
    const path = item.path.slice(prefix.length);
    const slash = path.indexOf("/");
    // Search and type filters span descendants. Browsing shows only one level.
    if (slash < 0 || terms.length || filter !== "All") {
      rows.set(item.kind === "folder" ? "dir:" + item.path : item.id, item);
    } else {
      const name = path.slice(0, slash);
      const id = "dir:" + prefix + name;
      if (!rows.has(id)) rows.set(id, {
        name, path: prefix + name, id, kind: "folder", size: 0, mime: "", viewer: "folder", updated: "", revision: 0,
      });
    }
  }
  return Array.from(rows.values()).sort((a, b) =>
    Number(b.kind === "folder") - Number(a.kind === "folder") ||
    (recent ? compareTimestamps(b.updated, a.updated) : 0) ||
    sorter.compare(displayName(a), displayName(b)));
}

function normalized(link: string) {
  try { link = decodeURIComponent(link); } catch { /* use the literal title */ }
  return link.split("#")[0].split("?")[0].replace(/\\/g, "/").replace(/\.md$/i, "").toLowerCase()
    .replace(/[-_\s]+/g, " ").trim();
}
export function related(items: Item[], url: string, current?: string) {
  const key = normalized(url);
  if (!key || /^[a-z][\w+.-]*:/.test(key) || key.startsWith("//")) return;
  const files = items.filter(item => item.kind !== "folder");
  const parent = current && !key.startsWith("/") ? normalized(current).split("/").slice(0,-1) : [];
  for (const piece of key.split("/")) {
    if (!piece || piece === ".") continue;
    if (piece === "..") {
      if (!parent.length) return;
      parent.pop();
    } else parent.push(piece);
  }
  // Prefer the note's own directory, then a full Garden path. Never let a
  // root file with the same basename win over a more specific link.
  const destination = parent.join("/");
  const exact = files.filter(item => normalized(item.path) === destination ||
    (!!item.originalPath && normalized(item.originalPath)===destination));
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  if (/(^|\/)\.\.?(\/|$)/.test(key)) return;
  const byPath = files.filter(item => [item.path,item.originalPath].some(path=>path &&
    (key===normalized(path) || key.endsWith("/"+normalized(path)))));
  if (byPath.length) {
    const longest = Math.max(...byPath.map(item => normalized(item.path).length));
    const best = byPath.filter(item => normalized(item.path).length === longest);
    return best.length === 1 ? best[0] : undefined;
  }
  const filename = key.split("/").at(-1);
  const candidates = files.filter(item => normalized(item.name) === filename || normalized(displayName(item)) === filename);
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function linkedPage(link: string) {
  const page = Number(/[?#&]page=(\d+)(?:[&#]|$)/i.exec(link)?.[1]);
  return Number.isSafeInteger(page) && page > 0 && page <= 1_000_000 ? page : undefined;
}

export function asData(bytes: Uint8Array, mime: string) {
  const blocks: string[] = [];
  for (let i = 0; i < bytes.length; i += 24576) blocks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
  return "data:" + mime.split(";")[0] + ";base64," + blocks.join("");
}
