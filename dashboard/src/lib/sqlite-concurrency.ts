import type Database from "better-sqlite3";

type Attempt = () => boolean;
const waiting = new WeakMap<Database.Database, Set<Attempt>>();

/** Recheck the oldest waiting writer. Yield between commits so a burst of
 * queued saves cannot monopolize the HTTP thread when a long lock is released. */
function drain(database: Database.Database, queue: Set<Attempt>) {
  const first = queue.values().next().value;
  if (!first) { waiting.delete(database); return; }
  if (first()) {
    queue.delete(first);
    setImmediate(drain, database, queue);
  } else setTimeout(drain, 50, database, queue);
}

/** Keep the connection's lock-wait budget, yielding while BEGIN IMMEDIATE is
 * busy. Only retry acquisition. The synchronous write body executes at most once. */
export function withSqliteWrite<T>(database: Database.Database, write: () => T, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    if (database.inTransaction) { resolve(database.transaction(write)()); return; }
    const timeout = Number(database.pragma("busy_timeout", { simple: true }));
    const deadline = performance.now() + timeout;
    let entered = false;
    const commit = database.transaction(() => {
      entered = true;
      database.pragma(`busy_timeout = ${timeout}`);
      return write();
    });
    const cancel = () => {
      waiting.get(database)?.delete(attempt);
      reject(signal?.reason);
    };
    const attempt = (): boolean => {
      try {
        database.pragma("busy_timeout = 0");
        try {
          resolve(commit.immediate());
        } finally {
          if (!entered && database.open) database.pragma(`busy_timeout = ${timeout}`);
        }
      } catch (error) {
        if (!entered && error instanceof Error && (error as { code?: string }).code === "SQLITE_BUSY") {
          if (performance.now() < deadline) return false;
          Object.assign(error, { status: 503 });
        }
        reject(error);
      }
      signal?.removeEventListener("abort", cancel);
      return true;
    };
    let queue = waiting.get(database);
    if (!queue && attempt()) return;
    if (!queue) {
      queue = new Set<Attempt>();
      waiting.set(database, queue);
      setTimeout(drain, 50, database, queue);
    }
    queue.add(attempt);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

// A Learn planning run writes for hours beside the dashboard, recovery sweeps
// and other workers on a 2.7 GB database. At 30 s one "database is locked"
// threw away a fully repaired Learning Map six hours in (telecom-1 M1,
// 2026-10-01); waiting longer only costs time when a writer is genuinely busy.
export const SQLITE_BUSY_TIMEOUT_MS = 120_000;

/**
 * Configure the shared Breadboard database for the multi-process runtime.
 *
 * The dashboard, status worker, and long-running Learn workers all open the
 * same file. WAL lets status readers keep observing a run while a worker
 * commits progress; the busy timeout still bounds genuine writer contention.
 */
export function configureSqliteConcurrency(
  database: Pick<Database.Database, "pragma">,
): void {
  database.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  const currentJournalMode = database.pragma("journal_mode", { simple: true });
  const journalMode =
    String(currentJournalMode).toLowerCase() === "wal"
      ? currentJournalMode
      : database.pragma("journal_mode = WAL", { simple: true });
  if (String(journalMode).toLowerCase() !== "wal") {
    throw new Error(
      `Breadboard requires SQLite WAL mode for concurrent workers; received ${String(journalMode)}.`,
    );
  }
}
