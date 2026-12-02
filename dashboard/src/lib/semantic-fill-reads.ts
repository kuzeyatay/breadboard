import type Database from "better-sqlite3";

export interface MissingVectorQuery { model: string; limit?: number }
type MissingPassage = { content_hash: string; content: string };

/** A limited read returns the next passages. An unlimited count returns no passage text. */
export function readMissingVectors(database: Database.Database, { model, limit }: MissingVectorQuery) {
  const missing = `FROM semantic_chunks c LEFT JOIN semantic_embedding_cache e
    ON e.content_hash = c.content_hash AND e.model = ? WHERE e.content_hash IS NULL`;
  if (limit === undefined) {
    const count = database.prepare(`SELECT count(DISTINCT c.content_hash) ${missing}`).pluck().get(model) as number;
    return { rows: [] as MissingPassage[], count };
  }
  const rows = database.prepare(`SELECT c.content_hash, min(c.content) AS content ${missing}
    GROUP BY c.content_hash LIMIT ?`).all(model, limit) as MissingPassage[];
  return { rows, count: rows.length };
}
