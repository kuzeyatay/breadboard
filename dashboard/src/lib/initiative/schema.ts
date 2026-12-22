// What Breadboard remembers about the things it tells the owner unprompted.
//
// The ledger is what stops initiative from turning into noise: every subject
// being watched, every finding and what became of it, every answer the owner
// already gave, and why each pass did or did not speak. Rows change status;
// nothing here is ever deleted.

import type DatabaseType from "better-sqlite3";

type Db = DatabaseType.Database;

export function ensureInitiativeSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS initiative_settings (
      user_id          INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      -- 'off' | 'practice' (finds and records, sends nothing) | 'on'
      mode             TEXT    NOT NULL DEFAULT 'off',
      quiet_start      TEXT    NOT NULL DEFAULT '23:00',
      quiet_end        TEXT    NOT NULL DEFAULT '08:00',
      min_gap_minutes  INTEGER NOT NULL DEFAULT 90,
      -- JSON object of source name -> false for the ones switched off.
      sources          TEXT    NOT NULL DEFAULT '{}',
      paused_until     INTEGER,
      interest_map     TEXT,
      interest_map_at  INTEGER,
      lease_owner      TEXT,
      lease_expires_at INTEGER NOT NULL DEFAULT 0,
      last_tick_at     INTEGER NOT NULL DEFAULT 0,
      updated_at       TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- A subject Breadboard is keeping an eye on for the owner.
    CREATE TABLE IF NOT EXISTS initiative_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key           TEXT    NOT NULL,
      kind          TEXT    NOT NULL DEFAULT 'utility',
      origin        TEXT    NOT NULL DEFAULT 'scout',
      category      TEXT    NOT NULL DEFAULT 'general',
      title         TEXT    NOT NULL,
      situation     TEXT    NOT NULL DEFAULT '',
      goal          TEXT    NOT NULL DEFAULT '',
      question      TEXT    NOT NULL DEFAULT '',
      source_quote  TEXT    NOT NULL DEFAULT '',
      priority      INTEGER NOT NULL DEFAULT 0,
      protected     INTEGER NOT NULL DEFAULT 0,
      revisit_at    INTEGER,
      parked_until  INTEGER,
      -- 'open' | 'closed' | 'muted'
      status        TEXT    NOT NULL DEFAULT 'open',
      researched_at INTEGER,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      UNIQUE (user_id, key)
    );
    CREATE INDEX IF NOT EXISTS idx_initiative_items_open
      ON initiative_items(user_id, status, priority DESC);

    -- What looking into a subject turned up, and what became of it.
    CREATE TABLE IF NOT EXISTS initiative_findings (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id             INTEGER REFERENCES initiative_items(id) ON DELETE SET NULL,
      subject_key         TEXT    NOT NULL,
      category            TEXT    NOT NULL DEFAULT 'general',
      claim               TEXT    NOT NULL,
      evidence            TEXT    NOT NULL DEFAULT '',
      source_urls         TEXT    NOT NULL DEFAULT '[]',
      why_it_matters      TEXT    NOT NULL DEFAULT '',
      offer               TEXT    NOT NULL DEFAULT '',
      scores              TEXT    NOT NULL DEFAULT '{}',
      -- 'candidate' | 'sent' | 'acted' | 'dismissed' | 'ignored' | 'expired'
      -- | 'superseded' | 'rejected'
      status              TEXT    NOT NULL DEFAULT 'candidate',
      reject_reason       TEXT,
      message_text        TEXT,
      sent_at             INTEGER,
      telegram_message_id INTEGER,
      expires_at          INTEGER,
      feedback            TEXT,
      feedback_at         INTEGER,
      research_text       TEXT,
      unverified          TEXT,
      created_at          INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_initiative_findings_user
      ON initiative_findings(user_id, status, created_at DESC);

    -- Only live, fully researched messages enter this queue. Practice drafts
    -- never become eligible for delivery when the owner switches modes.
    CREATE TABLE IF NOT EXISTS initiative_pending_deliveries (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      finding_id INTEGER NOT NULL UNIQUE REFERENCES initiative_findings(id) ON DELETE CASCADE,
      close_item INTEGER NOT NULL,
      sources TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS initiative_pending_judgments (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES initiative_items(id) ON DELETE CASCADE,
      research TEXT NOT NULL,
      sources TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS initiative_call_presence (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      seen_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS initiative_calls (
      finding_id INTEGER PRIMARY KEY REFERENCES initiative_findings(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      receiver TEXT,
      state TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_initiative_calls_owner ON initiative_calls(user_id, state);

    -- Things only the owner could say, kept so they are never asked twice.
    CREATE TABLE IF NOT EXISTS initiative_facts (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key        TEXT    NOT NULL,
      answer     TEXT    NOT NULL,
      settled_by TEXT    NOT NULL DEFAULT 'owner',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, key)
    );

    CREATE TABLE IF NOT EXISTS initiative_category_state (
      user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category       TEXT    NOT NULL,
      ignored_streak INTEGER NOT NULL DEFAULT 0,
      muted_until    INTEGER,
      PRIMARY KEY (user_id, category)
    );

    -- Signals already considered, so a pass with nothing new costs nothing.
    CREATE TABLE IF NOT EXISTS initiative_signals_seen (
      user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      signal_id TEXT    NOT NULL,
      seen_at   INTEGER NOT NULL,
      PRIMARY KEY (user_id, signal_id)
    );

    -- One row per pass: what it did, or why it stayed quiet.
    CREATE TABLE IF NOT EXISTS initiative_runs (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      started_at       INTEGER NOT NULL,
      -- 'quiet' | 'raised' | 'skipped' | 'practice'
      outcome          TEXT    NOT NULL,
      reason           TEXT,
      background_calls INTEGER NOT NULL DEFAULT 0,
      research_turns   INTEGER NOT NULL DEFAULT 0,
      detail           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_initiative_runs_user
      ON initiative_runs(user_id, started_at DESC);
  `);
  // The morning brief arrived after the table first shipped.
  const columns = db.prepare("PRAGMA table_info(initiative_settings)").all() as Array<{ name: string }>;
  const add = (name: string, definition: string) => {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE initiative_settings ADD COLUMN ${name} ${definition}`);
    }
  };
  add("morning_brief", "INTEGER NOT NULL DEFAULT 1");
  add("brief_on_activity", "INTEGER NOT NULL DEFAULT 0");
  add("call_first", "INTEGER NOT NULL DEFAULT 0");
  // Whether the owner picked the mode themselves. Until they do, the mode is
  // the product default (on), whatever an earlier build wrote into the row.
  add("mode_chosen", "INTEGER NOT NULL DEFAULT 0");
  // Local date (YYYY-MM-DD) of the last morning a brief was attempted.
  add("last_brief_day", "TEXT");
  add("last_brief_at", "INTEGER");
  // Which revision of the scout prompt chose the open subjects (see
  // SCOUT_REVISION in minds.ts); older ones are retired when it changes.
  add("scout_revision", "INTEGER NOT NULL DEFAULT 0");
  const itemColumns = db.prepare("PRAGMA table_info(initiative_items)").all() as Array<{ name: string }>;
  if (!itemColumns.some(column => column.name === "alternate_query")) {
    db.exec("ALTER TABLE initiative_items ADD COLUMN alternate_query TEXT");
  }
  if (!itemColumns.some(column => column.name === "discovery_result")) {
    db.exec("ALTER TABLE initiative_items ADD COLUMN discovery_result TEXT");
  }
  const findingColumns = db.prepare("PRAGMA table_info(initiative_findings)").all() as Array<{ name: string }>;
  if (!findingColumns.some(column => column.name === "unverified")) {
    db.exec("ALTER TABLE initiative_findings ADD COLUMN unverified TEXT");
  }
}
