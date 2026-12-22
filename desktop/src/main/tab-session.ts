import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { atomicWriteFile } from "./atomic-file";
import { savedViewState, type TabViewState } from "./tab-lifecycle";
import { readSettingsJson } from "./settings-json";
import { isTabGroupId, readTabGroups, type TabGroup } from "../shared/tab-groups";
import { normalizeTabGroups } from "./tab-groups";
import { authReturnPath, isAuthenticationUrl } from "../shared/auth-navigation";

export const TAB_SESSION_FILE = "tab-session.json";
const MAX_SESSION_FILE_BYTES = 32 * 1024 * 1024;
const unreadableSessions = new Set<string>();

export interface SavedTab {
  viewState?: TabViewState;
  groupId?: string;
  kind: "dashboard" | "local" | "browser";
  url: string;
  title: string;
  anchored: boolean;
  highlighted?: boolean;
  keepLoaded?: boolean;
}

export interface SavedTabWindow {
  groups?: TabGroup[];
  savedGroups?: SavedTabGroup[];
  tabs: SavedTab[];
  activeIndex: number;
}

export interface SavedTabGroup extends TabGroup { tabs: SavedTab[]; groups?: TabGroup[] }

export interface TabSession {
  version: 1;
  windows: SavedTabWindow[];
}

/** Rebind only the previous dashboard origin, retaining the exact chat/document. */
export function rebaseDashboardUrl(value: string, previous: string, next: string): string {
  try {
    const url = new URL(value);
    if (url.origin !== new URL(previous).origin) return value;
    const target = new URL(next);
    url.protocol = target.protocol;
    url.host = target.host;
    return url.toString();
  } catch {
    return value;
  }
}

function safeWebUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Dashboard paths survive the runtime choosing a different loopback port. */
export function saveTab(
  tab: { url: string; title: string; anchored: boolean; highlighted?: boolean; keepLoaded?: boolean; browser?: unknown; groupId?: string; viewState?: TabViewState },
  dashboardUrl: string,
): SavedTab | null {
  if (tab.browser) {
    if (tab.url && !safeWebUrl(tab.url)) return null;
    return { kind: "browser", url: tab.url, title: tab.title, anchored: tab.anchored,
      ...(tab.highlighted === true ? { highlighted: true } : {}),
      ...(typeof tab.keepLoaded === "boolean" ? { keepLoaded: tab.keepLoaded } : {}), ...(tab.groupId ? { groupId: tab.groupId } : {}) };
  }
  if (!safeWebUrl(tab.url)) return null;
  const url = new URL(tab.url);
  const dashboard = url.origin === new URL(dashboardUrl).origin;
  if (dashboard && isAuthenticationUrl(tab.url, dashboardUrl)) return null;
  // Do not restore the retired companion as a startup tab.
  if (dashboard && url.pathname.replace(/\/$/, "") === "/clicky") return null;
  return {
    kind: dashboard ? "dashboard" : "local",
    ...savedViewState(tab.url, dashboardUrl, tab.viewState),
    url: dashboard ? url.pathname + url.search + url.hash : url.toString(),
    title: tab.title,
    anchored: tab.anchored,
    ...(tab.highlighted === true ? { highlighted: true } : {}),
    ...(typeof tab.keepLoaded === "boolean" ? { keepLoaded: tab.keepLoaded } : {}),
    ...(tab.groupId ? { groupId: tab.groupId } : {}),
  };
}

export function restoredTabUrl(tab: SavedTab, dashboardUrl: string): string | null {
  if (tab.kind !== "dashboard") {
    return ((tab.kind === "browser" && tab.url === "") || safeWebUrl(tab.url)) ? tab.url : null;
  }
  try {
    const origin = new URL(dashboardUrl).origin;
    const target = new URL(tab.url, origin);
    if (isAuthenticationUrl(target.href, origin)) {
      return new URL(authReturnPath(target.searchParams.get("callbackUrl"), origin, "/terminal"), origin).href;
    }
    if (target.pathname.replace(/\/$/, "") === "/clicky") return null;
    return tab.url.startsWith("/") && target.origin === origin ? target.toString() : null;
  } catch {
    return null;
  }
}

function readSessionFile(file: string): { version: 1; windows: unknown[]; userId?: unknown } {
  const { value } = readSettingsJson(file, MAX_SESSION_FILE_BYTES);
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1 ||
      !("windows" in value) || !Array.isArray(value.windows)) throw new Error("Unrecognized tab session.");
  return value as { version: 1; windows: unknown[]; userId?: unknown };
}

function readSavedGroups(value: unknown): SavedTabGroup[] {
  if (!Array.isArray(value)) return [];
  const result: SavedTabGroup[] = [];
  const accepted = new Set<string>();
  for (const source of value) {
    const [root] = readTabGroups([source]);
    if (!root || accepted.has(root.id) || !Array.isArray(source.tabs)) continue;
    const tree = readTabGroups([root, ...(Array.isArray(source.groups) ? source.groups : [])]);
    const children = new Map<string, string[]>();
    for (const group of tree) {
      if (!group.parentId) continue;
      const siblings = children.get(group.parentId) ?? [];
      siblings.push(group.id);
      children.set(group.parentId, siblings);
    }
    const descendants = new Set<string>([root.id]);
    for (const parent of descendants) {
      for (const child of children.get(parent) ?? []) descendants.add(child);
    }
    const tabs: SavedTab[] = [];
    for (const entry of source.tabs) {
      const tab = readSavedTab(entry);
      if (tab) tabs.push({ ...tab, groupId: tab.groupId && descendants.has(tab.groupId) ? tab.groupId : root.id });
    }
    if (!tabs.length) continue;
    const host = { tabs: tabs.map((tab, id) => ({ ...tab, id })), groups: tree.filter(group => descendants.has(group.id)) };
    normalizeTabGroups(host);
    result.push({ ...root, tabs: host.tabs.map(({ id: _id, ...tab }) => tab), groups: host.groups.filter(group => group.id !== root.id) });
    accepted.add(root.id);
  }
  return result;
}

function decodeSession(windowsOnDisk: unknown[]): TabSession {
  const windows: SavedTabWindow[] = [];
  for (const item of windowsOnDisk) {
    const window = item as Partial<SavedTabWindow> | null;
    if (!window || !Array.isArray(window.tabs)) continue;
    const tabs: SavedTab[] = [];
    let activeIndex = 0;
    for (const [index, tab] of window.tabs.entries()) {
      const saved = readSavedTab(tab);
      if (!saved) continue;
      if (index === window.activeIndex) activeIndex = tabs.length;
      tabs.push(saved);
    }
    const activeTabIndex = activeIndex;
    const tree = { tabs: tabs.map((tab, id) => ({ ...tab, id })), groups: readTabGroups(window.groups) };
    normalizeTabGroups(tree);
    const groups = tree.groups;
    const orderedTabs = tree.tabs.map(({ id: _id, ...tab }) => tab);
    activeIndex = Math.max(0, tree.tabs.findIndex(tab => tab.id === activeTabIndex));
    const savedGroups = readSavedGroups(window.savedGroups);
    if (tabs.length || savedGroups.length) windows.push({ tabs: orderedTabs, activeIndex,
      ...(groups.length ? { groups } : {}), ...(savedGroups.length ? { savedGroups } : {}) });
  }
  return { version: 1, windows };
}

export function readTabSession(configDir: string): TabSession {
  const file = path.join(configDir, TAB_SESSION_FILE);
  try {
    const restored = decodeSession(readSessionFile(file).windows);
    unreadableSessions.delete(file);
    return restored;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadableSessions.add(file);
    return { version: 1, windows: [] };
  }
}

export function writeTabSession(configDir: string, session: TabSession): void {
  const file = path.join(configDir, TAB_SESSION_FILE);
  const text = JSON.stringify(session);
  const previous = fs.lstatSync(file, { throwIfNoEntry: false });
  if (Buffer.byteLength(text) > MAX_SESSION_FILE_BYTES || (previous?.size ?? 0) > MAX_SESSION_FILE_BYTES) {
    throw new Error("Tab session exceeds the supported size; the existing file was kept.");
  }
  if (previous && !previous.isFile()) throw new Error("Tab session must be a regular file.");
  if (unreadableSessions.has(file)) {
    if (previous) fs.copyFileSync(file, path.join(configDir, `tab-session.recovery-${randomUUID()}.json`), fs.constants.COPYFILE_EXCL);
    unreadableSessions.delete(file);
  }
  atomicWriteFile(file, text);
}

function readSavedTab(value: unknown): SavedTab | null {
  const tab = value as SavedTab | null;
  const origin = "http://127.0.0.1";
  if (!tab || !["dashboard", "local", "browser"].includes(tab.kind) || typeof tab.url !== "string" ||
      typeof tab.title !== "string" || typeof tab.anchored !== "boolean" || restoredTabUrl(tab, origin) === null) return null;
  const login = tab.kind === "dashboard" && isAuthenticationUrl(tab.url, origin);
  const restored = login ? new URL(restoredTabUrl(tab, origin)!) : null;
  return { kind: tab.kind, url: restored ? restored.pathname + restored.search + restored.hash : tab.url,
    ...(tab.kind === "dashboard" && !login ? savedViewState(tab.url, origin, tab.viewState) : {}),
    title: login ? "" : tab.title, anchored: tab.anchored,
    ...(isTabGroupId(tab.groupId) ? { groupId: tab.groupId } : {}),
    ...(tab.highlighted === true ? { highlighted: true } : {}),
    ...(typeof tab.keepLoaded === "boolean" ? { keepLoaded: tab.keepLoaded } : {}) };
}

function accountSessionDirectory(configDir: string, userId: string): string {
  if (!/^[1-9]\d*$/.test(userId)) throw new Error("Invalid tab session owner");
  return path.join(configDir, "tab-sessions", userId);
}

/** Claim the pre-account workspace once. Other accounts start with their own tabs. */
export function readAccountTabSession(configDir: string, userId: string): TabSession {
  const directory = accountSessionDirectory(configDir, userId);
  if (fs.existsSync(path.join(directory, TAB_SESSION_FILE))) return readTabSession(directory);
  const legacyPath = path.join(configDir, TAB_SESSION_FILE);
  try {
    const legacy = readSessionFile(legacyPath);
    if ("userId" in legacy && legacy.userId !== userId) return { version: 1, windows: [] };
    const saved = decodeSession(legacy.windows);
    if (!("userId" in legacy)) atomicWriteFile(legacyPath, JSON.stringify({ ...legacy, userId }));
    // The owner claim is already durable. A temporarily unwritable account
    // folder can be retried on the next save or launch without hiding the tabs.
    try { writeTabSession(directory, saved); } catch { /* Keep the claimed legacy snapshot. */ }
    return saved;
  } catch { return { version: 1, windows: [] }; }
}

export function writeAccountTabSession(configDir: string, userId: string, saved: TabSession): void {
  writeTabSession(accountSessionDirectory(configDir, userId), saved);
}
