"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  activeChatNotificationTargets,
  chatNotificationTargetKey,
  isChatNotificationTarget,
  createChatNotificationViewCheck,
  type ChatNotificationTarget,
} from "../chat-notification-inbox";
import { subscribeNotificationViews } from "../notification-view-presence";
import { pageWorkAllowed, presentedInterval } from "../presented-work";
import type { UnreadChatRecord } from "./unread";

const CHANGE_KEY = "breadboard:chat-read-changed:v1";
const EMPTY: readonly UnreadChatRecord[] = [];
let records: readonly UnreadChatRecord[] = EMPTY;
let recordsTag: string | null = null;
let snapshot = EMPTY;
let revision = 0;
let polling = false;
let interval: ReturnType<typeof presentedInterval> | undefined;
let stop: (() => void) | undefined;
const hidden = new Set<string>();
const marking = new Set<string>();
const listeners = new Set<() => void>();

function publish(next: readonly UnreadChatRecord[]): void {
  // Presence events can repeat between polls. The records from a single
  // response are immutable, so the common unchanged case needs no JSON.
  if (next.length === snapshot.length &&
      (next.every((record, i) => record === snapshot[i]) || JSON.stringify(next) === JSON.stringify(snapshot))) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

async function persist(body: { read?: string[]; seen?: ChatNotificationTarget }): Promise<void> {
  try {
    const response = await fetch("/api/chat-notifications", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), keepalive: true,
    });
    if (!response.ok) throw new Error("Reading state was not saved");
    // A GET already in flight may still contain the answers just read.
    revision++;
    try { window.localStorage.setItem(CHANGE_KEY, `${Date.now()}:${Math.random()}`); } catch { /* polling still synchronizes */ }
  } catch {
    // Keep the dot truthful if the write fails; a visible response is retried
    // on the next poll, and leaving the chat must not hide it permanently.
    for (const id of body.read ?? []) hidden.delete(id);
  }
}

function visibleUnread(markRead?: string[]): UnreadChatRecord[] {
  const viewed = createChatNotificationViewCheck();
  return records.filter(record => {
    if (hidden.has(record.id)) return false;
    if (!viewed(record)) return true;
    if (markRead && !marking.has(record.id)) markRead.push(record.id);
    return false;
  });
}

function readViewed(): void {
  const ids: string[] = [];
  const next = visibleUnread(ids);
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200);
    for (const id of batch) { hidden.add(id); marking.add(id); }
    void persist({ read: batch }).finally(() => {
      for (const id of batch) marking.delete(id);
    });
  }
  // A repeated id in an older inbox response must disappear everywhere.
  publish(ids.length ? next.filter(record => !hidden.has(record.id)) : next);
}

async function poll(): Promise<void> {
  if (polling || !pageWorkAllowed()) return;
  polling = true;
  const startedAt = revision;
  let success = false;
  try {
    const response = await fetch("/api/chat-notifications?unread=1", {
      cache: "no-store", signal: AbortSignal.timeout(10_000),
      ...(recordsTag && { headers: { "If-None-Match": recordsTag } }),
    });
    if (response.status === 304 && recordsTag && response.headers.get("etag") === recordsTag) {
      if (startedAt !== revision) return;
      success = true;
      // Visibility and failed read receipts can change even when no response
      // has been added or withdrawn. Recheck them against the retained rows.
      readViewed();
      return;
    }
    if (!response.ok) return;
    const data = await response.json() as { unread?: unknown };
    if (startedAt !== revision) return;
    if (!Array.isArray(data.unread)) return;
    success = true;
    records = data.unread.filter((record): record is UnreadChatRecord =>
      Boolean(record) && typeof record.id === "string" && isChatNotificationTarget(record.target));
    recordsTag = records.length === data.unread.length ? response.headers.get("etag") : null;
    const returned = new Set(records.map(record => record.id));
    for (const id of hidden) if (!returned.has(id) && !marking.has(id)) hidden.delete(id);
    readViewed();
  } catch { /* Preserve the last confirmed inbox until the next refresh. */ }
  finally {
    polling = false;
    // Retry an overlapping invalidation once. Focus and visibility events
    // during the same read do not need another round trip.
    if (startedAt !== revision && listeners.size) void poll();
    else interval?.settled(success);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    let viewedKeys = new Set<string>();
    const onView = () => {
      const targets = activeChatNotificationTargets();
      const nextKeys = new Set(targets.map(chatNotificationTargetKey));
      const opened = targets.filter(target => !viewedKeys.has(chatNotificationTargetKey(target)));
      if (opened.length || [...viewedKeys].some(key => !nextKeys.has(key))) {
        viewedKeys = nextKeys;
        // Also acknowledge answers absent from an old/unloaded rail snapshot.
        revision++;
        for (const target of opened) void persist({ seen: target }).then(() => { if (listeners.size) void poll(); });
      }
      readViewed();
    };
    const unsubscribeViews = subscribeNotificationViews(onView);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== CHANGE_KEY && event.key !== null) return;
      revision++;
      void poll();
    };
    // Only the periodic inbox refresh can wait. View receipts, explicit
    // invalidations and cross-window read changes still run immediately.
    interval = presentedInterval(poll, 3_000, { focus: true, deferCovered: true });
    window.addEventListener("storage", onStorage);
    stop = () => {
      unsubscribeViews();
      interval?.stop();
      interval = undefined;
      window.removeEventListener("storage", onStorage);
      stop = undefined;
      records = snapshot = EMPTY;
      recordsTag = null;
      hidden.clear();
      revision++;
    };
    onView();
    void poll();
  }
  return () => { listeners.delete(listener); if (!listeners.size) stop?.(); };
}

function chatId(record: UnreadChatRecord, gardenSlug?: string): string | null {
  const target = record.target;
  if (gardenSlug) return target.surface === "garden_chat" && target.gardenSlug === gardenSlug ? target.chatId : null;
  return target.surface === "dashboard_terminal" ? target.chatId : target.conversationId ?? null;
}

/** All lists read one account inbox; Garden legacy ids are aliases of hub ids. */
export function useUnreadChats(gardenSlug?: string) {
  const unread = useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
  const unreadChats = useMemo(() => new Set(unread.map(record => chatId(record, gardenSlug)).filter((id): id is string => id !== null)), [unread, gardenSlug]);
  const forgetUnreadChats = useCallback((ids: Iterable<string>) => {
    const deleted = new Set(ids);
    for (const record of records) if (deleted.has(chatId(record, gardenSlug) ?? "")) hidden.add(record.id);
    publish(visibleUnread());
  }, [gardenSlug]);
  return { unreadChats, forgetUnreadChats };
}
