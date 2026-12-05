import type Database from "better-sqlite3";

type Db = Database.Database;
type State = "ringing" | "playing" | "spoken" | "missed";
export type CallAction = "answer" | "decline" | "spoken" | "failed";
type Call = { finding_id: number; receiver: string | null; state: State; expires_at: number };
const RING_MS = 25_000;
const PLAYBACK_MS = 120_000;
const PRESENCE_MS = 18_000;

function enabled(db: Db, userId: number) {
  // Accounts from before the mode chooser use the normal product default.
  return Boolean(db.prepare(`SELECT 1 FROM initiative_settings WHERE user_id = ?
    AND call_first = 1 AND (mode_chosen = 0 OR mode = 'on')`).get(userId));
}

/** Only a visible, authenticated Breadboard window advertises availability.
 * The first window to see a ring owns its controls and its audio. */
export function pollSuggestionCall(db: Db, userId: number, receiver: string, now = Date.now()) {
  if (!enabled(db, userId)) return { enabled: false, call: null };
  return db.transaction(() => {
    db.prepare(`INSERT INTO initiative_call_presence(user_id,seen_at) VALUES (?,?)
      ON CONFLICT(user_id) DO UPDATE SET seen_at=excluded.seen_at WHERE seen_at < excluded.seen_at - 2000`).run(userId, now);
    const row = db.prepare(`SELECT finding_id,state,receiver,expires_at FROM initiative_calls
      WHERE user_id=? AND state IN ('ringing','playing') AND expires_at>? AND (receiver IS NULL OR receiver=?)
      ORDER BY finding_id LIMIT 1`).get(userId, now, receiver) as Call | undefined;
    if (!row) return { enabled: true, call: null };
    if (!row.receiver) db.prepare("UPDATE initiative_calls SET receiver=? WHERE user_id=? AND finding_id=?").run(receiver, userId, row.finding_id);
    return { enabled: true, call: { id: row.finding_id, state: row.state, expiresAt: row.expires_at } };
  }).immediate();
}

/** Only completed playback acknowledges delivery. Accepting a ring just
 * claims the suggestion and gives the selected voice time to read it. */
export function respondToSuggestionCall(db: Db, userId: number, receiver: string, id: number, action: CallAction, now = Date.now()) {
  if (!enabled(db, userId)) return null;
  const before = action === "answer" || action === "decline" ? "ringing" : "playing";
  const after = action === "answer" ? "playing" : action === "spoken" ? "spoken" : "missed";
  return db.transaction(() => {
    const changed = db.prepare(`UPDATE initiative_calls SET state=?, expires_at=? WHERE finding_id=?
      AND user_id=? AND receiver=? AND state=? AND expires_at>?`)
      .run(after, now + PLAYBACK_MS, id, userId, receiver, before, now);
    if (!changed.changes) return null;
    const text = action === "answer" ? db.prepare("SELECT message_text FROM initiative_findings WHERE id=? AND user_id=?")
      .pluck().get(id, userId) as string : undefined;
    return { state: after, ...(text ? { text } : {}) };
  }).immediate();
}

/** Durable across dashboard or scheduler restarts. A delivery retry can check
 * the previous outcome, but cannot ring twice for the same suggestion. */
export async function offerSuggestionCall(db: Db, userId: number, id: number, timing = {
  now: Date.now, wait: () => new Promise<void>(resolve => setTimeout(resolve, 500)),
}): Promise<boolean> {
  const now = timing.now();
  const read = db.prepare("SELECT state, expires_at FROM initiative_calls WHERE user_id=? AND finding_id=?");
  let call = read.get(userId, id) as Call | undefined;
  if (!call) {
    if (!enabled(db, userId)) return false;
    db.prepare(`INSERT OR IGNORE INTO initiative_calls(finding_id,user_id,state,expires_at)
      SELECT id,user_id,CASE WHEN EXISTS (SELECT 1 FROM initiative_call_presence WHERE user_id=? AND seen_at>?)
        THEN 'ringing' ELSE 'missed' END, ? FROM initiative_findings WHERE id=? AND user_id=?`)
      .run(userId, now - PRESENCE_MS, now + RING_MS, id, userId);
    call = read.get(userId, id) as Call | undefined;
  }
  while (call && (call.state === "ringing" || call.state === "playing")) {
    if (timing.now() >= call.expires_at || !enabled(db, userId)) {
      db.prepare(`UPDATE initiative_calls SET state='missed' WHERE user_id=? AND finding_id=? AND state=?
        AND expires_at=?`).run(userId, id, call.state, call.expires_at);
    } else await timing.wait();
    call = read.get(userId, id) as Call | undefined;
  }
  return call?.state === "spoken";
}
