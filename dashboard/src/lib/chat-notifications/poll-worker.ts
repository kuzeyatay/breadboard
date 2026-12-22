import Database from "better-sqlite3";
import { listPendingChatNotifications, readUnreadInbox } from "./store.ts";

export interface ChatPoll {
  database: string;
  readonly: boolean;
  userId: number;
  kind: "pending" | "unread";
  known?: string;
}

export type ChatPollResult =
  | { kind: "pending"; rows: ReturnType<typeof listPendingChatNotifications> }
  | ReturnType<typeof readUnreadInbox>;

// The parent supplies the authenticated owner and its own database path.
// The first poll can initialize that account's baseline. Never create an
// empty database if the data volume disappears, or run the dashboard's
// migrations in this child. Reuse the connection, never the previous rows.
let connection: Database.Database | undefined;
function poll(job: ChatPoll): ChatPollResult {
  if (!Number.isSafeInteger(job.userId) || job.userId < 1 ||
      (job.kind !== "pending" && job.kind !== "unread")) throw new Error("Invalid chat poll");
  if (connection?.name !== job.database || connection.readonly !== job.readonly) {
    connection?.close();
    connection = undefined;
    const next = new Database(job.database, { fileMustExist: true, readonly: job.readonly, timeout: 5_000 });
    try {
      next.pragma("foreign_keys = ON");
      connection = next;
    } catch (error) {
      next.close();
      throw error;
    }
  }
  return job.kind === "unread"
    ? readUnreadInbox(connection, job.userId, job.known)
    : { kind: "pending", rows: listPendingChatNotifications(connection, job.userId) };
}

process.on("disconnect", () => process.exit(0));
process.on("message", (job: ChatPoll) => {
  let reply: { result: ChatPollResult } | { error: string; status: number };
  try {
    reply = { result: poll(job) };
  } catch {
    connection?.close();
    connection = undefined;
    reply = { error: "Chat notifications are temporarily unavailable.", status: 503 };
  }
  if (process.connected) process.send!(reply, error => { if (error) process.exit(1); });
});
