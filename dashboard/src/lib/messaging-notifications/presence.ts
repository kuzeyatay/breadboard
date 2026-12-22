import type Database from "better-sqlite3";

// Only an expiry per signed-in account. No screen captures, input contents,
// conversation IDs or activity history. A closed or frozen window stops renewing.
const LEASE_MS = 15_000;
const initialized = new WeakSet<Database.Database>();

function ensurePresence(db: Database.Database) {
  if (initialized.has(db)) return;
  db.exec('CREATE TABLE IF NOT EXISTS notification_presence (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL)');
  initialized.add(db);
}

export function recordAttendance(db: Database.Database, userId: number, now = Date.now()) {
  ensurePresence(db);
  db.prepare('INSERT INTO notification_presence (user_id, expires_at) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET expires_at = excluded.expires_at')
    .run(userId, now + LEASE_MS);
}

function attendanceExpiry(db: Database.Database, userId: number, now: number): number {
  ensurePresence(db);
  const until = db.prepare('SELECT expires_at FROM notification_presence WHERE user_id = ?').pluck().get(userId) as number | undefined;
  return until !== undefined && until <= now + LEASE_MS ? until : 0;
}

export function isAttending(db: Database.Database, userId: number, now = Date.now()): boolean {
  return attendanceExpiry(db, userId, now) > now;
}

// Windows counts the first 90 seconds away as active. Let an unread result
// survive that interval and the last dashboard lease. If the owner carried on
// working beyond it, don't replay a day's worth of desktop notifications.
const LEAVE_GRACE_MS = 2 * 60_000;

export function statusDelivery(db: Database.Database, userId: number, completedAt: number, now = Date.now()): "wait" | "skip" | "send" {
  const until = attendanceExpiry(db, userId, now);
  if (until && until - LEASE_MS >= completedAt + LEAVE_GRACE_MS) return "skip";
  return until > now ? "wait" : "send";
}
