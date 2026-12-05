import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { DEFAULT_MODEL, normalizeAssistantModelId } from "../../src/lib/ai-models.ts";
import { normalizeChatmockBaseUrl } from "../../src/lib/chatmock-server.ts";

export function activeFallback() {
  const root = process.env.BREADBOARD_DATA_DIR || path.join(process.env.APPDATA, "breadboard-desktop", "Data");
  const endpoints = JSON.parse(fs.readFileSync(path.join(root, "runtime", "endpoints.json"), "utf8"));
  const baseUrl = normalizeChatmockBaseUrl(endpoints.urls.chatmock);
  assert.ok(baseUrl && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname));
  const db = new Database(path.join(root, "database", "brain.db"), { readonly: true, fileMustExist: true });
  let model;
  try {
    let userId = Number(process.env.BREADBOARD_TEST_USER_ID);
    if (!userId) {
      const owners = db.prepare(`SELECT owner_user_id FROM telegram_settings WHERE owner_user_id IS NOT NULL
        UNION SELECT owner_user_id FROM whatsapp_settings WHERE owner_user_id IS NOT NULL`).all();
      assert.equal(owners.length, 1, "Set BREADBOARD_TEST_USER_ID to choose the profile for this check.");
      userId = owners[0].owner_user_id;
    }
    const row = db.prepare("SELECT fallback_model FROM hermes_user_settings WHERE user_id = ?").get(userId);
    model = normalizeAssistantModelId(row?.fallback_model) ?? DEFAULT_MODEL;
  } finally { db.close(); }
  return { model, baseUrl };
}
