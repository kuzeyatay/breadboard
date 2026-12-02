// Standing "always allow" rules for terminal commands, per user. A rule is a
// command prefix (see terminal-command-prefix.ts) the user approved from a
// permission card; later commands with that prefix skip the card.

import type DatabaseType from "better-sqlite3";
import { createHash } from "node:crypto";

import db from "../db.ts";
import { commandMatchesPrefix, commandRulePrefix } from "./terminal-command-prefix.ts";

type Db = DatabaseType.Database;

export interface TerminalCommandRule {
  id: number;
  prefix: string[];
  createdAt: string;
}

let schemaReady = false;

function handle(database?: Db): Db {
  const target = database ?? db;
  if (database || !schemaReady) {
    target.exec(`
      CREATE TABLE IF NOT EXISTS terminal_command_rules (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        -- JSON array of tokens, matched case-insensitively from the start.
        prefix     TEXT    NOT NULL,
        created_at TEXT    NOT NULL DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_terminal_command_rules_unique
        ON terminal_command_rules(user_id, prefix);
    `);
    if (!database) schemaReady = true;
  }
  return target;
}

export function listTerminalCommandRules(userId: number, database?: Db): TerminalCommandRule[] {
  const rows = handle(database)
    .prepare("SELECT id, prefix, created_at FROM terminal_command_rules WHERE user_id = ? ORDER BY id")
    .all(userId) as Array<{ id: number; prefix: string; created_at: string }>;
  return rows.flatMap((row) => {
    try {
      const prefix = JSON.parse(row.prefix);
      return Array.isArray(prefix) && prefix.every((token) => typeof token === "string")
        ? [{ id: row.id, prefix, createdAt: row.created_at }]
        : [];
    } catch {
      return [];
    }
  });
}

/** Store the rule for `command`; null when the command is not ruleable. */
export function addTerminalCommandRule(userId: number, command: string, database?: Db): string[] | null {
  const prefix = commandRulePrefix(command);
  if (!prefix) return null;
  handle(database)
    .prepare("INSERT OR IGNORE INTO terminal_command_rules (user_id, prefix) VALUES (?, ?)")
    .run(userId, JSON.stringify(prefix));
  return prefix;
}

export function removeTerminalCommandRule(userId: number, id: number, database?: Db): boolean {
  return handle(database)
    .prepare("DELETE FROM terminal_command_rules WHERE user_id = ? AND id = ?")
    .run(userId, id).changes > 0;
}

/** The stored rule that allows `command`, if any. */
export function matchingTerminalCommandRule(
  userId: number,
  command: string,
  database?: Db,
): TerminalCommandRule | null {
  return listTerminalCommandRules(userId, database)
    .find((rule) => commandMatchesPrefix(command, rule.prefix)) ?? null;
}

// Key by both session and rule: parallel tools can wait in the same chat.
const PENDING_TTL_MS = 15 * 60_000;
type PendingCommand = { command: string; at: number; count: number };
const pending: Map<string, PendingCommand> =
  ((globalThis as Record<string, unknown>).__breadboardTerminalApprovalRules ??= new Map()) as
    Map<string, PendingCommand>;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function rememberPendingTerminalCommand(runtimeSessionId: number, command: string): void {
  const now = Date.now();
  for (const [key, entry] of pending) {
    if (now - entry.at >= PENDING_TTL_MS) pending.delete(key);
  }
  // Hermes uses the digest of the plugin's rule key as its request id suffix.
  const rule = digest(`plugin_rule:breadboard-terminal:${digest(command.trim())}`);
  const key = `${runtimeSessionId}:${rule}`;
  pending.set(key, { command, at: now, count: (pending.get(key)?.count ?? 0) + 1 });
}

export function takePendingTerminalCommand(runtimeSessionId: number, requestId: string): string | null {
  const rule = /^[a-f0-9]{32}:([a-f0-9]{64})$/.exec(requestId)?.[1];
  if (!rule) return null;
  const key = `${runtimeSessionId}:${rule}`;
  const entry = pending.get(key);
  if (!entry || Date.now() - entry.at >= PENDING_TTL_MS) {
    pending.delete(key);
    return null;
  }
  if (--entry.count === 0) pending.delete(key);
  return entry.command;
}
