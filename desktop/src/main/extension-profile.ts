import { createHash } from "node:crypto";
import { isBrowserBookmarks, type BrowserBookmark, type BrowserHistoryEntry } from "../shared/ipc-contract";

// Breadboard stores unique URLs. Keep their extension IDs stable when the
// order changes without exposing owner keys or paths to the saved data.
function itemId(url: string): string {
  return createHash("sha256").update(url).digest("hex");
}

export function historyItem(entry: BrowserHistoryEntry) {
  return { id: itemId(entry.url), url: entry.url, title: entry.title, lastVisitTime: entry.visitedAt };
}

// The profile retains the most recent visit per URL. Expose that record
// without synthesizing visits for previous days or unrelated accounts.
export function historyVisits(entries: BrowserHistoryEntry[], url: unknown) {
  if (typeof url !== "string") throw new Error("Expected a history URL.");
  return entries.filter(entry => entry.url === url).map(entry => ({
    id: itemId(url), visitId: itemId(url + "\n" + entry.visitedAt), visitTime: entry.visitedAt,
    referringVisitId: "0", transition: "link", isLocal: true,
  }));
}

interface HistoryQuery { text?: string; startTime?: number; endTime?: number; maxResults?: number }

export function searchHistory(entries: BrowserHistoryEntry[], query: HistoryQuery = {}) {
  const needle = String(query.text ?? "").toLowerCase();
  const start = query.startTime ?? Date.now() - 24 * 60 * 60 * 1000;
  const end = query.endTime ?? Date.now();
  const limit = Math.max(0, Math.min(1000, query.maxResults ?? 100));
  return entries.filter(item => item.visitedAt >= start && item.visitedAt <= end &&
    (item.url + " " + item.title).toLowerCase().includes(needle)).slice(0, limit).map(historyItem);
}

interface BookmarkNode {
  id: string;
  parentId?: string;
  index?: number;
  title: string;
  url?: string;
  folderType?: string;
  children?: BookmarkNode[];
}

function bookmarkLinks(bookmarks: BrowserBookmark[]) {
  return bookmarks.map(({ title, url }, index) => ({ id: itemId(url), parentId: "1", index, title, url }));
}

/** Breadboard has one bookmarks bar per account. The caller cannot supply
 * a different account or target a product page. */
export function queryBookmarks(bookmarks: BrowserBookmark[], method: string, value: unknown) {
  const links = bookmarkLinks(bookmarks);
  const bar: BookmarkNode = { id: "1", parentId: "0", index: 0, title: "Bookmarks bar", folderType: "bookmarks-bar", children: links };
  const root: BookmarkNode = { id: "0", title: "", children: [bar] };
  const nodes: BookmarkNode[] = [root, bar, ...links];
  const get = (id: unknown) => {
    const node = nodes.find(node => node.id === id);
    if (!node) throw new Error("Unknown bookmark.");
    return node;
  };
  const shallow = ({ children, ...node }: BookmarkNode) => node;
  switch (method) {
    case "bookmarks.getTree": return [root];
    case "bookmarks.getRecent": {
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new Error("Invalid bookmark count.");
      return links.reverse().slice(0, value);
    }
    case "bookmarks.getSubTree": return [get(value)];
    case "bookmarks.get": return [value].flat().map(id => shallow(get(id)));
    case "bookmarks.getChildren": return (get(value).children ?? []).map(shallow);
    case "bookmarks.search": {
      const query = typeof value === "string" ? { query: value } : value as { query?: string; title?: string; url?: string };
      const words = String(query.query ?? "").toLowerCase().split(/\s+/);
      return links.filter(link => (query.url === undefined || query.url === link.url) &&
        (query.title === undefined || query.title === link.title) &&
        words.every(word => (link.title + " " + link.url).toLowerCase().includes(word)));
    }
    default: throw new Error("Unknown bookmark operation.");
  }
}

export function bookmarkEdit(current: BrowserBookmark[], method: string, [first, second]: any[]) {
  const create = method === "bookmarks.create";
  const details = create ? first : second ?? {};
  const items = [...current];
  const from = create ? -1 : items.findIndex(item => itemId(item.url) === first);
  if (!create && from === -1) throw new Error("Unknown bookmark.");
  if (details.parentId !== undefined && details.parentId !== "1") throw new Error("Choose the bookmarks bar.");
  const old = items[from];
  if (method === "bookmarks.remove" || method === "bookmarks.removeTree") {
    items.splice(from, 1);
    return { items, result: undefined, action: "remove a bookmark", item: old! };
  }
  const move = method === "bookmarks.move";
  if (!create && !move && method !== "bookmarks.update") throw new Error("Unknown bookmark operation.");
  if (old) items.splice(from, 1);
  const index = move || create ? details.index ?? items.length : from;
  if (!Number.isInteger(index) || index < 0 || index > items.length) throw new Error("Invalid bookmark index.");
  const value = move ? old?.url : details.url ?? old?.url;
  if (typeof value !== "string" || value.length > 32768) throw new Error("Expected a web bookmark URL.");
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("Invalid bookmark URL.");
  const title = move ? old!.title : String(details.title ?? old?.title ?? "").trim().slice(0, 100) || url.hostname;
  const item = { title, url: url.href, iconUrl: old?.url === url.href ? old.iconUrl : new URL("/favicon.ico", url).href };
  items.splice(index, 0, item);
  if (!isBrowserBookmarks(items)) throw new Error("The bookmarks bar is full or already contains this page.");
  return { items, result: bookmarkLinks(items)[index], item, action: create ? "add a bookmark" : move ? "move a bookmark" : "update a bookmark" };
}

export function bookmarkEvents(previous: BrowserBookmark[], current: BrowserBookmark[], emit: (name: string, ...args: unknown[]) => void) {
  const before = bookmarkLinks(previous), after = bookmarkLinks(current);
  const newer = new Map(after.map(item => [item.id, item]));
  const older = new Map(before.map(item => [item.id, item]));
  for (const node of before) {
    if (!newer.has(node.id)) emit("bookmarks.onRemoved", node.id, { parentId: "1", index: node.index, node });
  }
  const shared = before.filter(node => newer.has(node.id));
  const next = after.filter(node => older.has(node.id));
  let reordered = false;
  for (const node of after) {
    const old = older.get(node.id);
    if (!old) { emit("bookmarks.onCreated", node.id, node); continue; }
    if (node.title !== old.title) emit("bookmarks.onChanged", node.id, { title: node.title, url: node.url });
    if (shared.indexOf(old) !== next.indexOf(node)) {
      emit("bookmarks.onMoved", node.id, { parentId: "1", index: node.index, oldParentId: "1", oldIndex: old.index });
      reordered = true;
    }
  }
  if (reordered) emit("bookmarks.onChildrenReordered", "1", { childIds: after.map(node => node.id) });
}
