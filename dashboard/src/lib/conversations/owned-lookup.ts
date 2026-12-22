import type Database from "better-sqlite3";
import type { ConversationRow } from "./store.ts";

// Keep the two ownership checks together. Status-only readers should not
// need the entire turn, upload, memory and transcript implementation.
const publicLookups = new WeakMap<Database.Database, Database.Statement>();
const gardenLookups = new WeakMap<Database.Database, Database.Statement>();

export function findOwnedConversation(database: Database.Database, publicId: string, userId: number) {
  let query = publicLookups.get(database);
  if (!query) {
    query = database.prepare("SELECT * FROM conversations WHERE public_id = ? AND user_id = ?");
    publicLookups.set(database, query);
  }
  return query.get(publicId, userId) as ConversationRow | undefined;
}

export function findOwnedGardenConversation(database: Database.Database, sessionId: number, userId: number) {
  let query = gardenLookups.get(database);
  if (!query) {
    query = database.prepare(`
      SELECT c.* FROM conversations c
      JOIN chat_sessions cs ON cs.conversation_id = c.id
      WHERE cs.id = ? AND cs.user_id = ? AND c.user_id = ? AND c.surface = 'garden_chat'
    `);
    gardenLookups.set(database, query);
  }
  return query.get(sessionId, userId, userId) as ConversationRow | undefined;
}
