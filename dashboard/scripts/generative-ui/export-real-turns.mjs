// Exports real chat turns for the usefulness QA, read-only.
//
//   node scripts/generative-ui/export-real-turns.mjs <path to brain.db> <out.json> [--limit 150]
//
// Each turn is a user question, the answer that was given, the few messages
// before it, and what companion (if any) the app attached at the time. The
// output holds real chat content: keep it out of the repository.
import fs from "node:fs";
import { createRequire } from "node:module";

const Database = createRequire(import.meta.url)("better-sqlite3");
const [dbPath, outPath] = process.argv.slice(2);
const limitAt = process.argv.indexOf("--limit");
const limit = limitAt >= 0 ? Number(process.argv[limitAt + 1]) : 150;
if (!dbPath || !outPath) {
  console.error("Usage: export-real-turns.mjs <brain.db> <out.json> [--limit N]");
  process.exit(2);
}
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const answers = db.prepare(`
  SELECT m.id, m.conversation_id AS conversation, m.order_index AS position, m.content, m.metadata
  FROM conversation_messages m
  WHERE m.role = 'assistant' AND m.status = 'complete' AND length(m.content) >= 160
    AND json_valid(m.metadata) AND json_extract(m.metadata, '$.interactiveAnswer.status') IS NOT NULL
  ORDER BY m.id DESC LIMIT ?`).all(limit).reverse();
const before = db.prepare(`
  SELECT role, content FROM conversation_messages
  WHERE conversation_id = ? AND order_index < ? AND length(content) > 0 ORDER BY order_index DESC LIMIT 6`);
const SKIPPED = new Set(["not_eligible", "goal_turn", "busy", "continuation", "missing"]);
const turns = [];
for (const row of answers) {
  const metadata = JSON.parse(row.metadata);
  const was = metadata.interactiveAnswer ?? {};
  if (SKIPPED.has(was.reason)) continue;
  const earlier = before.all(row.conversation, row.position).reverse();
  const lastUser = earlier.map((message) => message.role).lastIndexOf("user");
  if (lastUser < 0) continue;
  turns.push({
    id: row.id,
    conversation: row.conversation,
    position: row.position,
    question: earlier[lastUser].content,
    answer: row.content,
    transcript: earlier.slice(0, lastUser).map((message) => `[${message.role}] ${message.content.slice(0, 1500)}`).join("\n\n"),
    // What the app did at the time.
    was: { status: was.status ?? null, kind: was.kind ?? null, reason: was.reason ?? null },
    program: (metadata.uiResources ?? []).find((resource) => resource.kind === "openui-answer")?.data?.program ?? null,
    hadCards: (metadata.uiResources ?? []).some((resource) => resource.kind !== "openui-answer"),
  });
}
fs.writeFileSync(outPath, JSON.stringify(turns, null, 1));
console.log(`${turns.length} turns from ${new Set(turns.map((turn) => turn.conversation)).size} conversations → ${outPath}`);
