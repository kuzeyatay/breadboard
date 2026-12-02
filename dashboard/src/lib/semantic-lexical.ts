import type Database from "better-sqlite3";
import type { ChunkRow } from "./semantic-retrieval.ts";

export interface LexicalQuery {
  gardens: string[];
  match: string;
  terms: Array<[string, string]>;
}

export function readLexicalWeights(database: Database.Database, gardens: string[], terms: LexicalQuery['terms']) {
  const weights = new Map<string, number>();
  if (!gardens.length || !terms.length) return weights;
  const scope = gardens.map(() => "?").join(", ");
  const total = database.prepare(`SELECT count(*) FROM semantic_chunks WHERE garden_slug IN (${scope})`).pluck().get(...gardens) as number;
  const count = database.prepare(`SELECT count(*) FROM semantic_chunks_fts WHERE semantic_chunks_fts MATCH ? AND garden_slug IN (${scope})`).pluck();
  for (const [token, expression] of terms) {
    const matching = count.get(expression, ...gardens) as number;
    if (matching > 0) weights.set(token, Math.log(1 + total / matching));
  }
  return weights;
}

export function readLexicalCandidates(database: Database.Database, { gardens, match, terms }: LexicalQuery) {
  if (!gardens.length || !match) return { rows: [] as ChunkRow[], weights: new Map<string, number>() };
  const scope = gardens.map(() => "?").join(", ");
  const rows = database.prepare(`
    SELECT c.* FROM semantic_chunks_fts CROSS JOIN semantic_chunks c ON c.id = semantic_chunks_fts.id
    WHERE semantic_chunks_fts MATCH ? AND rank MATCH 'bm25(0.0, 0.0, 8.0, 5.0, 1.0, 4.0, 3.0, 7.0)'
      AND c.garden_slug IN (${scope}) ORDER BY rank LIMIT 60
  `).all(match, ...gardens) as ChunkRow[];
  return { rows, weights: readLexicalWeights(database, gardens, terms) };
}
