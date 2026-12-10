import type Database from "better-sqlite3";
import {
  READING_KINDS, READING_SESSION_GAP_MS, readingCoverage, readingDepth,
  type ReadingDepth, type ReadingKind, type ReadingReport,
} from "./reading-dwell.ts";

/**
 * One row per section a person has spent attended time on. Re-reading adds to
 * the same row, so the table grows with what is read, not with how often.
 * Only website rows carry text (a short sample of what was on screen);
 * Garden pages, PDFs and chat answers are already stored and are referred to by key.
 */
const KIND_CHECK = `CHECK (kind IN (${READING_KINDS.map(kind => `'${kind}'`).join(", ")}))`;
const tableSql = (name: string) => `CREATE TABLE ${name} (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL ${KIND_CHECK},
    source TEXT NOT NULL,
    section TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    heading TEXT NOT NULL DEFAULT '',
    words INTEGER NOT NULL DEFAULT 0,
    active_ms INTEGER NOT NULL DEFAULT 0,
    sessions INTEGER NOT NULL DEFAULT 1,
    first_read_at INTEGER NOT NULL,
    last_read_at INTEGER NOT NULL,
    excerpt TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (user_id, kind, source, section)
  )`;
const COLUMNS = "user_id, kind, source, section, title, heading, words, active_ms, sessions, first_read_at, last_read_at, excerpt";

function storedTableSql(db: Database.Database): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'reading_dwell'").get() as { sql?: string } | undefined;
  return row?.sql ?? null;
}

/** True when the table exists and accepts every kind of reading. */
export function readingDwellSchemaCurrent(db: Database.Database): boolean {
  const sql = storedTableSql(db);
  return Boolean(sql && READING_KINDS.every(kind => sql.includes(`'${kind}'`)));
}

export function ensureReadingDwellSchema(db: Database.Database): void {
  if (storedTableSql(db) && !readingDwellSchemaCurrent(db)) {
    // A table from before a kind existed would refuse it. Rebuild it with every row kept.
    db.transaction(() => {
      db.exec(tableSql("reading_dwell_next"));
      db.exec(`INSERT INTO reading_dwell_next (${COLUMNS}) SELECT ${COLUMNS} FROM reading_dwell`);
      db.exec("DROP TABLE reading_dwell");
      db.exec("ALTER TABLE reading_dwell_next RENAME TO reading_dwell");
    })();
  }
  db.exec(`${tableSql("IF NOT EXISTS reading_dwell")};
  CREATE INDEX IF NOT EXISTS reading_dwell_recent ON reading_dwell(user_id, last_read_at);`);
}

export function recordReading(db: Database.Database, userId: number, report: ReadingReport, now = Date.now()): number {
  const upsert = db.prepare(`INSERT INTO reading_dwell
      (user_id, kind, source, section, title, heading, words, active_ms, sessions, first_read_at, last_read_at, excerpt)
    VALUES (@userId, @kind, @source, @section, @title, @heading, @words, @ms, 1, @now, @now, @excerpt)
    ON CONFLICT(user_id, kind, source, section) DO UPDATE SET
      active_ms = reading_dwell.active_ms + excluded.active_ms,
      sessions = reading_dwell.sessions + (excluded.last_read_at - reading_dwell.last_read_at > @gap),
      last_read_at = MAX(reading_dwell.last_read_at, excluded.last_read_at),
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE reading_dwell.title END,
      heading = CASE WHEN excluded.heading != '' THEN excluded.heading ELSE reading_dwell.heading END,
      words = CASE WHEN excluded.words > 0 THEN excluded.words ELSE reading_dwell.words END,
      excerpt = CASE WHEN excluded.excerpt != '' THEN excluded.excerpt ELSE reading_dwell.excerpt END`);
  const write = db.transaction(() => {
    for (const section of report.sections) {
      upsert.run({
        userId, kind: report.kind, source: report.source, section: section.key, title: report.title,
        heading: section.heading, words: section.words, ms: section.ms, now, excerpt: section.excerpt,
        gap: READING_SESSION_GAP_MS,
      });
    }
  });
  write();
  return report.sections.length;
}

export interface ReadingRecord {
  kind: ReadingKind;
  source: string;
  section: string;
  title: string;
  heading: string;
  words: number;
  activeMs: number;
  sessions: number;
  firstReadAt: number;
  lastReadAt: number;
  coverage: number | null;
  depth: ReadingDepth;
  excerpt: string;
}

interface ReadingRow {
  kind: ReadingKind; source: string; section: string; title: string; heading: string; words: number;
  active_ms: number; sessions: number; first_read_at: number; last_read_at: number; excerpt: string;
}

export function listReading(db: Database.Database, userId: number, options: { kind?: ReadingKind; since?: number; limit?: number } = {}): ReadingRecord[] {
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
  const rows = db.prepare(`SELECT kind, source, section, title, heading, words, active_ms, sessions, first_read_at, last_read_at, excerpt
    FROM reading_dwell WHERE user_id = ? AND (? IS NULL OR kind = ?) AND last_read_at >= ?
    ORDER BY last_read_at DESC LIMIT ?`)
    .all(userId, options.kind ?? null, options.kind ?? null, options.since ?? 0, limit) as ReadingRow[];
  return rows.map(row => ({
    kind: row.kind, source: row.source, section: row.section, title: row.title, heading: row.heading,
    words: row.words, activeMs: row.active_ms, sessions: row.sessions, firstReadAt: row.first_read_at,
    lastReadAt: row.last_read_at, coverage: readingCoverage(row.active_ms, row.words),
    depth: readingDepth(row.active_ms, row.words), excerpt: row.excerpt,
  }));
}

/** For a person clearing their own browsing history; never used to save space. */
export function forgetReading(db: Database.Database, userId: number, kind: ReadingKind, source?: string): number {
  return source === undefined
    ? db.prepare("DELETE FROM reading_dwell WHERE user_id = ? AND kind = ?").run(userId, kind).changes
    : db.prepare("DELETE FROM reading_dwell WHERE user_id = ? AND kind = ? AND source = ?").run(userId, kind, source).changes;
}
