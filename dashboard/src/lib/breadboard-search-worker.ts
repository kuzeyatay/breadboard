import Database from "better-sqlite3";
import { searchBreadboard } from "./breadboard-search-server.ts";
import type { BreadboardSearchResponse } from "./breadboard-search.ts";

export interface SearchJob { database: string; userId: number; query: string }
export type SearchReply = { result: BreadboardSearchResponse } | { error: string };

// The parent dispatches one search at a time. Reuse this connection so the
// incremental garden index keeps its freshness cache between keystrokes.
let db: Database.Database | undefined;
process.on("disconnect", () => process.exit(0));
process.on("message", async ({ database, userId, query }: SearchJob) => {
  let reply: SearchReply;
  try {
    if (db?.name !== database) {
      const next = new Database(database, { fileMustExist: true });
      next.pragma("foreign_keys = ON");
      db?.close();
      db = next;
    }
    reply = { result: await searchBreadboard(db, userId, query) };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : "Breadboard search failed." };
  }
  if (process.connected) process.send!(reply);
});
