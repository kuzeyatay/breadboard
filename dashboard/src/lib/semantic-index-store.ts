import type Database from "better-sqlite3";
import type { RetrievalChunk } from "./semantic-retrieval.ts";

export type IndexChunk = RetrievalChunk & { pageHash: string; conceptTerms: string[] };
export interface GardenIndexJob { file: string; garden: string; fingerprint?: string; timeout?: number }

const columns = `id, garden_slug, garden_name, page_slug, page_rel_path, page_title,
  section_title, heading, content, primary_concepts, supporting_concepts, claim_ids, claim_texts,
  evidence_anchors, source_type, source_file, locations, source_priority, page_hash, content_hash, updated_at`;

/** Stage incoming pages on this connection before acquiring a write lock on the library. */
export function stageGardenIndex(database: Database.Database, garden: string, fingerprint?: string) {
  database.exec(`
    CREATE TEMP TABLE incoming_passages AS SELECT ${columns}, '' AS concepts, '' AS claims, '' AS anchors
      FROM main.semantic_chunks LIMIT 0;
    CREATE INDEX temp.incoming_passage_path ON incoming_passages(page_rel_path);
    CREATE TEMP TABLE changed_passage_paths(path TEXT PRIMARY KEY);
  `);
  const insert = database.prepare(`INSERT INTO temp.incoming_passages VALUES (${Array(24).fill("?").join(",")})`);
  const now = new Date().toISOString();
  const append = database.transaction((batch: IndexChunk[]) => {
    for (const chunk of batch) {
      insert.run(chunk.id, garden, chunk.gardenName, chunk.pageSlug, chunk.pageRelPath, chunk.pageTitle,
        chunk.sectionTitle, chunk.heading, chunk.content, JSON.stringify(chunk.primaryConcepts),
        JSON.stringify(chunk.supportingConcepts), JSON.stringify(chunk.claimIds), JSON.stringify(chunk.claimTexts),
        JSON.stringify(chunk.evidenceAnchors), chunk.sourceType, chunk.sourceFile, JSON.stringify(chunk.locations),
        chunk.sourcePriority, chunk.pageHash, chunk.contentHash, now,
        chunk.conceptTerms.join(" "), chunk.claimTexts.join(" "), chunk.evidenceAnchors.join(" "));
    }
  });
  const commit = database.transaction(() => {
    const changedPages = database.prepare(`
      INSERT INTO temp.changed_passage_paths
      WITH incoming AS (SELECT page_rel_path, min(page_hash) hash, count(*) n FROM temp.incoming_passages GROUP BY page_rel_path),
        prior AS (SELECT page_rel_path, min(page_hash) hash, count(*) n FROM main.semantic_chunks WHERE garden_slug = ? GROUP BY page_rel_path)
      SELECT i.page_rel_path FROM incoming i LEFT JOIN prior p USING (page_rel_path)
      WHERE p.hash IS NULL OR i.hash <> p.hash OR i.n <> p.n
    `).run(garden).changes;
    const removed = database.prepare(`
      INSERT INTO temp.changed_passage_paths
      SELECT page_rel_path FROM main.semantic_chunks WHERE garden_slug = ?
      EXCEPT SELECT page_rel_path FROM temp.incoming_passages
    `).run(garden).changes;
    if (changedPages || removed) {
      const affected = "page_rel_path IN (SELECT path FROM temp.changed_passage_paths)";
      const old = `FROM main.semantic_chunks WHERE garden_slug = ? AND ${affected}`;
      if (database.prepare(`SELECT 1 ${old} LIMIT 1`).get(garden)) {
        // FTS id is unindexed. Make one pass across it for all modified and removed pages.
        database.prepare(`DELETE FROM main.semantic_chunks_fts WHERE id IN (SELECT id ${old})`).run(garden);
        database.prepare(`DELETE ${old}`).run(garden);
      }
      const incoming = `FROM temp.incoming_passages WHERE ${affected} ORDER BY rowid`;
      database.exec(`
        INSERT INTO main.semantic_chunks (${columns}) SELECT ${columns} ${incoming};
        INSERT INTO main.semantic_chunks_fts (id, garden_slug, title, heading, content, concepts, claims, anchors)
          SELECT id, garden_slug, page_title, heading, content, concepts, claims, anchors ${incoming};
      `);
    }
    if (fingerprint) database.prepare("INSERT OR REPLACE INTO main.semantic_garden_fingerprints(garden_slug, fingerprint) VALUES (?, ?)").run(garden, fingerprint);
    return changedPages;
  });
  return {
    append,
    commit: () => commit.immediate(),
    close: () => database.exec("DROP TABLE temp.changed_passage_paths; DROP TABLE temp.incoming_passages"),
  };
}

export function* indexChunkBatches(chunks: Iterable<IndexChunk>) {
  let batch: IndexChunk[] = [];
  let characters = 0;
  for (const chunk of chunks) {
    batch.push(chunk);
    characters += chunk.content.length;
    if (batch.length >= 128 || characters >= 128_000) {
      yield batch;
      batch = [];
      characters = 0;
    }
  }
  if (batch.length) yield batch;
}
