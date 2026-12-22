import type Database from "better-sqlite3";
import type { SyncableCalendar } from "./types.ts";

// Shared by the read-only finite worker check and CalendarStore. A caller
// can inspect timing and pending work without opening the vault or writing
// to the database. All delivery still goes through the per-user store.
export function listSyncableCalendars(db: Database.Database): SyncableCalendar[] {
  const rows = db
    .prepare(
      `SELECT id, user_id, name, caldav_url, caldav_username,
              last_synced_at, caldav_failures, caldav_lease_until
         FROM calendar_collections
        WHERE caldav_url IS NOT NULL
        ORDER BY id`,
    )
    .all() as {
    id: number;
    user_id: number;
    name: string;
    caldav_url: string;
    caldav_username: string | null;
    last_synced_at: string | null;
    caldav_failures: number;
    caldav_lease_until: string | null;
  }[];

  return rows.map((row) => ({
    userId: row.user_id,
    calendarId: row.id,
    name: row.name,
    url: row.caldav_url,
    username: row.caldav_username,
    lastSyncedAt: row.last_synced_at,
    failures: row.caldav_failures,
    leaseUntil: row.caldav_lease_until,
  }));
}

export function hasPendingRemoteWork(db: Database.Database, userId: number, calendarId: number): boolean {
  const row = db
    .prepare(
      `SELECT
         EXISTS (SELECT 1 FROM calendar_events
                  WHERE user_id = ? AND calendar_id = ? AND remote_dirty = 1) AS dirty,
         EXISTS (SELECT 1 FROM calendar_remote_tombstones
                  WHERE user_id = ? AND calendar_id = ?) AS deleted`,
    )
    .get(userId, calendarId, userId, calendarId) as { dirty: number; deleted: number };
  return row.dirty === 1 || row.deleted === 1;
}
