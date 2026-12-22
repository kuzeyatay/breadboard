import type Database from "better-sqlite3";
import { dashboardReadWorker } from "../dashboard-read-worker.ts";
import type { ChatPoll, ChatPollResult } from "./poll-worker.ts";
import { listPendingChatNotifications, readUnreadInbox } from "./store.ts";

// One bounded queue for all windows and both polling endpoints. A slow
// SQLite call may time out in the child while the HTTP health probe and
// unrelated routes continue to run on the dashboard.
const read = dashboardReadWorker<ChatPoll, ChatPollResult>(
  "src/lib/chat-notifications/poll-worker.ts", "Chat notifications", 20_000,
);

interface Poll {
  result: Promise<ChatPollResult>;
  controller: AbortController;
  subscribers: number;
}
const flights = new WeakMap<Database.Database, Map<string, Poll>>();

// Only the common SQLite read is shared. A voice inbox, the history view and
// the unread indicator still apply their own delivery/attendance semantics.
export function invalidateChatPoll(db: Database.Database, userId: number) {
  const active = flights.get(db);
  if (!active) return;
  for (const key of active.keys()) if (key.startsWith(userId + ":")) active.delete(key);
}

function readOnce(db: Database.Database, userId: number, kind: ChatPoll["kind"], signal?: AbortSignal, known?: string) {
  const active = flights.get(db) ?? new Map<string, Poll>();
  flights.set(db, active);
  // Only callers holding the same revision can share a bodyless reply.
  const key = userId + ":" + kind + ":" + (known ?? "");
  let poll = active.get(key);
  if (!poll) {
    const controller = new AbortController();
    const result = read({ database: db.name, readonly: db.readonly, userId, kind, known }, controller.signal)
      .finally(() => { if (active.get(key)?.result === result) active.delete(key); });
    poll = { result, controller, subscribers: 0 };
    active.set(key, poll);
  }
  const current = poll;
  current.subscribers++;
  if (!signal) return current.result;
  return new Promise<ChatPollResult>((resolve, reject) => {
    const cancel = () => {
      reject(signal.reason);
      if (--current.subscribers === 0) {
        if (active.get(key) === current) active.delete(key);
        current.controller.abort(signal.reason);
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    current.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

export async function pendingChatPoll(db: Database.Database, userId: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (db.memory) return listPendingChatNotifications(db, userId);
  const result = await readOnce(db, userId, "pending", signal);
  if (result.kind !== "pending") throw new Error("Unexpected notification response");
  return result.rows;
}

export async function unreadInboxPoll(db: Database.Database, userId: number, validator: string | null, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const known = validator && /^"unread-[\w-]{43}"$/.test(validator) ? validator : undefined;
  if (db.memory) return readUnreadInbox(db, userId, known);
  const result = await readOnce(db, userId, "unread", signal, known);
  if (result.kind !== "unread" || (result.rows === null && (!known || result.etag !== known))) {
    throw new Error("Unexpected unread response");
  }
  return result;
}

export async function unreadChatPoll(db: Database.Database, userId: number, signal?: AbortSignal) {
  const result = await unreadInboxPoll(db, userId, null, signal);
  if (result.rows === null) throw new Error("Missing unread response");
  return result.rows;
}
