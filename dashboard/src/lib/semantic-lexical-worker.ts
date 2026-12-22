import Database from "better-sqlite3";
import { readLexicalCandidates, readLexicalWeights, type LexicalQuery } from "./semantic-lexical.ts";
import { readVectorCandidates, type VectorQuery } from "./semantic-vectors.ts";
import { snapshotHints } from "./semantic-vector-hints.ts";
import { tryNativeHints } from "./semantic-native-hints.ts";
import { readMissingVectors, type MissingVectorQuery } from "./semantic-fill-reads.ts";
import { readNeighborPassages, type NeighborQuery } from "./semantic-graph-read.ts";

export type SemanticJob = { file: string; query: LexicalQuery } | { file: string; vector: VectorQuery } |
  { file: string; neighbors: NeighborQuery } |
  { file: string; weights: Pick<LexicalQuery, "gardens" | "terms"> };

process.on("disconnect", () => process.exit(0));
export type VectorFillJob = { file: string; missing: MissingVectorQuery };
process.on("message", async (job: SemanticJob | VectorFillJob) => {
  let database: Database.Database | undefined;
  try {
    database = new Database(job.file, { readonly: true, fileMustExist: true });
    let result;
    if ("missing" in job) result = readMissingVectors(database, job.missing);
    else if ("neighbors" in job) {
      database.exec("BEGIN");
      const neighbors = await readNeighborPassages(database, job.neighbors, true);
      database.exec("COMMIT");
      result = { rows: [], weights: new Map<string, number>(), neighbors };
    }
    else if ("vector" in job) {
      database.exec("BEGIN");
      const hints = snapshotHints(database, job.vector.model, job.vector.queryVector.length);
      if (hints) await tryNativeHints(database,job.vector,hints);
      const rows = await readVectorCandidates(database, job.vector, true, hints);
      database.exec("COMMIT");
      result = { rows, weights: new Map<string, number>() };
    }
    else result = database.transaction(() => "weights" in job
      ? { rows: [], weights: readLexicalWeights(database!, job.weights.gardens, job.weights.terms) }
      : readLexicalCandidates(database!, job.query))();
    if (process.connected) process.send!({ result });
  } catch (error) {
    if (process.connected) process.send!({ error: error instanceof Error ? error.message : "Semantic search failed." });
  } finally { database?.close(); }
});
