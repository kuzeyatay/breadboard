import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { BOT_EFFORTS, BOT_SHAPES, type BotDefinition, type BotEffort, type BotInput } from "./types.ts";
import { LEGACY_PREBUILT_PERSONALITIES, PREBUILT_BOTS } from "./presets.ts";
import { typedByOwnerSql } from "../initiative/gate.ts";
import type { BotMentionContext } from "./types.ts";
import { readBotMentionContext } from "./mention-history.ts";

export interface BotMemory { id: number; text: string }

export class BotStoreError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function validateBotInput(value: unknown): BotInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BotStoreError(400, "Invalid bot.");
  const input = value as Record<string, unknown>;
  function field(key: string, limit: number, required = true): string {
    const text = typeof input[key] === "string" ? input[key].trim() : "";
    if ((required && !text) || text.length > limit || /[\u0000-\u0008]/.test(text)) throw new BotStoreError(400, `${key} must contain ${required ? "1" : "0"}–${limit} characters.`);
    return text;
  }
  const avatar = input.avatar as Record<string, unknown> | null;
  if (!avatar || !BOT_SHAPES.includes(avatar.shape as never) ||
      typeof avatar.color !== "string" || !/^#[0-9a-f]{6}$/i.test(avatar.color) ||
      !["eyes", "mouth"].includes(String(avatar.face))) throw new BotStoreError(400, "Choose a valid avatar shape, color, and face.");
  const effort = input.effort === undefined || input.effort === null || input.effort === "" ? null : input.effort;
  if (effort !== null && !BOT_EFFORTS.includes(effort as BotEffort)) throw new BotStoreError(400, "Choose a valid thinking effort.");
  return { name: field("name", 60), description: field("description", 180, false), personality: field("personality", 6000), avatar: { shape: avatar.shape as BotInput["avatar"]["shape"], color: avatar.color, face: avatar.face as "eyes" | "mouth" }, effort: effort as BotEffort | null };
}

interface BotRow { id: string; name: string; description: string; personality: string; avatar: string; effort: string | null; prebuilt: number; archived: number; updated_at: string }
function present(row: BotRow): BotDefinition {
  return { id: row.id, name: row.name, description: row.description, personality: row.personality, avatar: JSON.parse(row.avatar), effort: (row.effort as BotEffort | null) ?? null, prebuilt: Boolean(row.prebuilt), archived: Boolean(row.archived), updatedAt: row.updated_at };
}

export class BotsStore {
  private db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_bots (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
      personality TEXT NOT NULL, avatar TEXT NOT NULL,
      prebuilt INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, id)
    );
    CREATE TABLE IF NOT EXISTS bot_chats (
      user_id INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, bot_id),
      FOREIGN KEY (user_id, bot_id) REFERENCES conversation_bots(user_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS bot_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id, bot_id) REFERENCES conversation_bots(user_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS bot_memories_bot ON bot_memories(user_id, bot_id, id);
    CREATE TABLE IF NOT EXISTS bot_chat_mentions (
      target_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
      direct INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (target_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS bot_chat_mentions_message ON bot_chat_mentions(message_id);`);
    if (!(db.prepare("PRAGMA table_info(bot_chat_mentions)").all() as { name: string }[]).some(column => column.name === "direct")) {
      db.exec("ALTER TABLE bot_chat_mentions ADD COLUMN direct INTEGER NOT NULL DEFAULT 1");
    }
    if (!(db.prepare("PRAGMA table_info(conversation_bots)").all() as { name: string }[]).some((column) => column.name === "effort")) {
      db.exec("ALTER TABLE conversation_bots ADD COLUMN effort TEXT");
    }
  }
  // Each bot's own memory, as in orgo-teammates (remember / recall over a per-bot
  // table): what Sage learns stays Sage's, apart from the account-wide memory Bread uses.
  remember(userId: number, botId: string, text: string): BotMemory {
    this.get(userId, botId);
    const clean = text.replace(/\s+/g, " ").trim().slice(0, 500);
    if (!clean) throw new BotStoreError(400, "A memory needs some text.");
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM bot_memories WHERE user_id=? AND bot_id=?").get(userId, botId) as { n: number };
    // ponytail: oldest memory drops past 200; consolidate with a model pass if bots outgrow it.
    if (count.n >= 200) this.db.prepare("DELETE FROM bot_memories WHERE id = (SELECT MIN(id) FROM bot_memories WHERE user_id=? AND bot_id=?)").run(userId, botId);
    const id = Number(this.db.prepare("INSERT INTO bot_memories(user_id,bot_id,text) VALUES (?,?,?)").run(userId, botId, clean).lastInsertRowid);
    return { id, text: clean };
  }
  forget(userId: number, botId: string, id: number): boolean {
    return this.db.prepare("DELETE FROM bot_memories WHERE user_id=? AND bot_id=? AND id=?").run(userId, botId, id).changes > 0;
  }
  /** Newest first; with a query, those sharing a word with it come first (orgo's recall). */
  recall(userId: number, botId: string, query = "", limit = 20): BotMemory[] {
    const all = this.db.prepare("SELECT id, text FROM bot_memories WHERE user_id=? AND bot_id=? ORDER BY id DESC").all(userId, botId) as BotMemory[];
    const words = query.toLowerCase().split(/\W+/).filter((word) => word.length > 2);
    if (!words.length) return all.slice(0, limit);
    const score = (memory: BotMemory) => words.filter((word) => memory.text.toLowerCase().includes(word)).length;
    return all.map((memory) => [memory, score(memory)] as const)
      .sort((a, b) => b[1] - a[1]).slice(0, limit).map(([memory]) => memory);
  }
  seed(userId: number): void {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO conversation_bots
      (user_id,id,name,description,personality,avatar,effort,prebuilt) VALUES (?,?,?,?,?,?,?,1)`);
    // A default the user never edited still has its first companion personality:
    // give it the working job. An edited one is the user's and stays as it is.
    const upgrade = this.db.prepare(`UPDATE conversation_bots SET description=?, personality=?, effort=?, updated_at=datetime('now')
      WHERE user_id=? AND id=? AND prebuilt=1 AND personality=?`);
    this.db.transaction(() => {
      for (const bot of PREBUILT_BOTS) {
        insert.run(userId, bot.id, bot.name, bot.description, bot.personality, JSON.stringify(bot.avatar), bot.effort ?? null);
        for (const legacy of LEGACY_PREBUILT_PERSONALITIES[bot.id] ?? []) upgrade.run(bot.description, bot.personality, bot.effort ?? null, userId, bot.id, legacy);
      }
    })();
  }
  list(userId: number): BotDefinition[] {
    this.seed(userId);
    return (this.db.prepare("SELECT * FROM conversation_bots WHERE user_id=? AND archived=0 ORDER BY prebuilt DESC, name COLLATE NOCASE").all(userId) as BotRow[]).map(present);
  }
  get(userId: number, id: string, includeArchived = false): BotDefinition {
    const row = this.db.prepare(`SELECT * FROM conversation_bots WHERE user_id=? AND id=? ${includeArchived ? "" : "AND archived=0"}`).get(userId, id) as BotRow | undefined;
    if (!row) throw new BotStoreError(404, "Bot not found.");
    return present(row);
  }
  save(userId: number, value: unknown, id?: string): BotDefinition {
    const input = validateBotInput(value);
    if (id !== undefined) this.get(userId, id);
    else {
      this.seed(userId);
      const count = this.db.prepare("SELECT COUNT(*) AS n FROM conversation_bots WHERE user_id=? AND archived=0").get(userId) as { n: number };
      if (count.n >= 100) throw new BotStoreError(400, "You can keep up to 100 bots. Remove one before creating another.");
    }
    const botId = id ?? `bot_${randomUUID()}`;
    if (id !== undefined) this.db.prepare(`UPDATE conversation_bots SET name=?,description=?,personality=?,avatar=?,effort=?,updated_at=datetime('now') WHERE user_id=? AND id=?`).run(input.name, input.description, input.personality, JSON.stringify(input.avatar), input.effort ?? null, userId, id);
    else this.db.prepare(`INSERT INTO conversation_bots(user_id,id,name,description,personality,avatar,effort) VALUES (?,?,?,?,?,?,?)`).run(userId, botId, input.name, input.description, input.personality, JSON.stringify(input.avatar), input.effort ?? null);
    return this.get(userId, botId);
  }
  archive(userId: number, id: string): void {
    this.get(userId, id);
    // Keep the identity and personality of existing chats. Removing a bot from
    // the roster must never erase a conversation or silently turn it into Bread.
    this.db.prepare("UPDATE conversation_bots SET archived=1,updated_at=datetime('now') WHERE user_id=? AND id=?").run(userId, id);
  }
  forConversation(userId: number, publicId: string): BotDefinition | null {
    const row = this.db.prepare(`SELECT b.* FROM conversation_bots b
      JOIN bot_chats bc ON bc.user_id=b.user_id AND bc.bot_id=b.id
      JOIN conversations c ON c.id=bc.conversation_id AND c.user_id=bc.user_id
      WHERE c.user_id=? AND c.public_id=?`).get(userId, publicId) as BotRow | undefined;
    return row ? present(row) : null;
  }
  /** Opening the directory chat and receiving an unsolicited reply both precede first contact. */
  defaultChatSummaries(userId: number, breadId: number) {
    const rows = this.db.prepare(`WITH default_chats AS (
      SELECT id, title AS name, 'bread' AS bot_id FROM conversations WHERE user_id = ? AND id = ?
      UNION ALL
      SELECT bc.conversation_id, b.name, b.id FROM bot_chats bc
      JOIN conversation_bots b ON b.user_id = bc.user_id AND b.id = bc.bot_id
      WHERE bc.user_id = ? AND b.prebuilt = 1 AND b.archived = 0
    )
    SELECT d.id, d.name, d.bot_id, EXISTS (
      SELECT 1 FROM conversation_messages m WHERE m.conversation_id = d.id AND m.role = 'user'
        AND ${typedByOwnerSql("m")}
        AND CASE WHEN json_valid(m.metadata) THEN
          NOT COALESCE(json_extract(m.metadata, '$.internalAgentContinuation'), 0)
          AND json_type(m.metadata, '$.chatCoordination') IS NULL
          AND json_type(m.metadata, '$.delegatedAgentRun') IS NULL
          AND json_type(m.metadata, '$.goalContinuation') IS NULL
        ELSE 1 END
    ) OR EXISTS (SELECT 1 FROM bot_chat_mentions mention WHERE mention.target_id = d.id AND mention.direct = 1)
    AS contacted FROM default_chats d`).all(userId, breadId, userId) as { id: number; name: string; bot_id: string; contacted: number }[];
    return new Map(rows.map(row => [row.id, { title: row.name, defaultBotId: row.bot_id, defaultBotContacted: Boolean(row.contacted) }]));
  }
  linkMention(userId: number, targetPublicId: string, messageId: number, direct = true) {
    this.db.prepare(`INSERT INTO bot_chat_mentions(target_id, message_id, direct)
      SELECT target.id, m.id, ? FROM conversations target
      JOIN conversation_messages m ON m.id = ? AND m.role = 'user'
      JOIN conversations source ON source.id = m.conversation_id AND source.user_id = target.user_id
      WHERE target.user_id = ? AND target.public_id = ? AND target.id <> source.id
        AND source.temporary = 0 AND source.buzz_room_id IS NULL
      ON CONFLICT(target_id, message_id) DO UPDATE SET direct = MAX(direct, excluded.direct)`).run(Number(direct), messageId, userId, targetPublicId);
  }
  mentionContext(userId: number, chatId: string, query = ""): BotMentionContext[] {
    return readBotMentionContext(this.db, userId, chatId, query);
  }
  chat(userId: number, botId: string, create: (name: string) => { id: number; public_id: string }): string {
    return this.db.transaction(() => {
      if (PREBUILT_BOTS.some(bot => bot.id === botId) &&
          !this.db.prepare("SELECT 1 FROM conversation_bots WHERE user_id = ? AND id = ?").get(userId, botId)) {
        this.seed(userId);
      }
      const bot = this.get(userId, botId);
      const current = this.db.prepare(`SELECT c.id, c.public_id, c.archived_at FROM bot_chats b JOIN conversations c ON c.id=b.conversation_id AND c.user_id=b.user_id WHERE b.user_id=? AND b.bot_id=?`).get(userId, botId) as { id: number; public_id: string; archived_at: string | null } | undefined;
      if (current) {
        if (current.archived_at) this.db.prepare("UPDATE conversations SET archived_at = NULL WHERE id = ? AND user_id = ?").run(current.id, userId);
        return current.public_id;
      }
      const conversation = create(bot.name);
      const owner = this.db.prepare("SELECT user_id FROM conversations WHERE id=?").get(conversation.id) as { user_id: number } | undefined;
      if (owner?.user_id !== userId) throw new BotStoreError(403, "Conversation owner mismatch.");
      this.db.prepare("INSERT INTO bot_chats(user_id,bot_id,conversation_id) VALUES (?,?,?)").run(userId, botId, conversation.id);
      return conversation.public_id;
    })();
  }
}
