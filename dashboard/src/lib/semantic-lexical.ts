import type Database from "better-sqlite3";
import type { ChunkRow } from "./semantic-retrieval.ts";

// Keep both letters in a bare conversion question. General text search
// discards single letters, leaving words like "once" as the entire query.
// Match only the whole request so a named topic or a new course wins.
export function formulaSymbols(request: string): [string, string] | undefined {
  const m = /^(?:(?:so|then|please)[, ]+)?(?:(?:how (?:do|can|would) (?:i|we|you) )?(?:get|find|calculate|derive|express|write|solve for)|what(?:'s| is)) ([a-z]) (?:from|in terms of|given|(?:once|if|when) (?:i|we|you) (?:know|have)) ([a-z])[?!.]*$/i
    .exec(request.trim().replace(/\s+/g," "));
  if (m && m[1].toLowerCase() !== m[2].toLowerCase()) return [m[1],m[2]];
}

export interface LexicalQuery {
  gardens: string[];
  match: string;
  terms: Array<[string, string]>;
}

export interface TermCounts {
  total: number;
  matches: Map<string, number>;
}

function readTermCounts(database: Database.Database, gardens: string[], terms: LexicalQuery['terms']): TermCounts {
  const matches = new Map<string, number>();
  if (!gardens.length || !terms.length) return { total: 0, matches };
  const scope = gardens.map(() => "?").join(", ");
  const total = database.prepare(`SELECT count(*) FROM semantic_chunks WHERE garden_slug IN (${scope})`).pluck().get(...gardens) as number;
  const count = database.prepare(`SELECT count(*) FROM semantic_chunks_fts WHERE semantic_chunks_fts MATCH ? AND garden_slug IN (${scope})`).pluck();
  for (const [token, expression] of terms) {
    const matching = count.get(expression, ...gardens) as number;
    if (matching > 0) matches.set(token, matching);
  }
  return { total, matches };
}

export function termWeights({ total, matches }: TermCounts): Map<string, number> {
  return new Map([...matches].map(([token, matching]) => [token, Math.log(1 + total / matching)]));
}

export function readLexicalWeights(database: Database.Database, gardens: string[], terms: LexicalQuery['terms']) {
  return termWeights(readTermCounts(database, gardens, terms));
}

export function readLexicalCandidates(database: Database.Database, { gardens, match, terms }: LexicalQuery) {
  if (!gardens.length || !match) return { rows: [] as ChunkRow[], weights: new Map<string, number>(), counts: { total: 0, matches: new Map<string, number>() } };
  const scope = gardens.map(() => "?").join(", ");
  const rows = database.prepare(`
    SELECT c.* FROM semantic_chunks_fts CROSS JOIN semantic_chunks c ON c.id = semantic_chunks_fts.id
    WHERE semantic_chunks_fts MATCH ? AND rank MATCH 'bm25(0.0, 0.0, 8.0, 5.0, 1.0, 4.0, 3.0, 7.0)'
      AND c.garden_slug IN (${scope}) ORDER BY rank LIMIT 60
  `).all(match, ...gardens) as ChunkRow[];
  const counts = readTermCounts(database, gardens, terms);
  return { rows, weights: termWeights(counts), counts };
}
