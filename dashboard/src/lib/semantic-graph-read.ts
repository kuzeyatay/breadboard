import type Database from "better-sqlite3";
import type { ChunkRow } from "./semantic-retrieval.ts";
import { gardenChunkBatches } from "./semantic-vectors.ts";

export function jsonStrings(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

export type NeighborQuery = { garden: string; slugs: string[] };
type ConceptRow = Pick<ChunkRow, "id" | "primary_concepts" | "supporting_concepts">;
export type NeighborPassage = { slug: string; row: ChunkRow };

export async function readNeighborPassages(database: Database.Database, { garden, slugs }: NeighborQuery, isolatedReader = false) {
  const wanted = new Set(slugs);
  const byConcept = new Map<string, string[]>();
  const select = "SELECT id, primary_concepts, supporting_concepts FROM semantic_chunks WHERE garden_slug = ?";
  let filled = 0;
  const remember = (row: ConceptRow) => {
    for (const slug of new Set([...jsonStrings(row.primary_concepts), ...jsonStrings(row.supporting_concepts)])) {
      if (!wanted.has(slug)) continue;
      const ids = byConcept.get(slug) ?? [];
      if (ids.length >= 2) continue;
      ids.push(row.id);
      byConcept.set(slug, ids);
      if (ids.length === 2) filled++;
    }
    return filled === wanted.size;
  };
  if (!wanted.size) return [];
  if (isolatedReader) {
    for (const row of database.prepare(select + " ORDER BY id").iterate(garden)) {
      if (remember(row as ConceptRow)) break;
    }
  } else {
    const statement = database.prepare(select + " AND id > ? ORDER BY id LIMIT ?");
    const batches = gardenChunkBatches((after, size) => statement.all(garden, after, size) as ConceptRow[]);
    search: for await (const batch of batches) {
      for (const row of batch) if (remember(row)) break search;
    }
  }
  // Follow the graph's relation order and read text only for passages that will be returned.
  const get = database.prepare("SELECT * FROM semantic_chunks WHERE garden_slug = ? AND id = ?");
  const passages: NeighborPassage[] = [];
  for (const slug of wanted) {
    for (const id of byConcept.get(slug) ?? []) {
      const row = get.get(garden, id) as ChunkRow | undefined;
      if (row) passages.push({ slug, row });
      if (passages.length === 6) return passages;
    }
  }
  return passages;
}
