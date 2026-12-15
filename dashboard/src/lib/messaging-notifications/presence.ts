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

export function isAttending(db: Database.Database, userId: number, now = Date.now()): boolean {
  ensurePresence(db);
  const until = db.prepare('SELECT expires_at FROM notification_presence WHERE user_id = ?').pluck().get(userId) as number | undefined;
  return until !== undefined && until > now && until <= now + LEASE_MS;
}
