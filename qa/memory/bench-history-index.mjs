// node qa/memory/bench-history-index.mjs [earlier/history-recall.ts]
// Compare just the indexer in fresh processes on the same local schema.
// No real profile, model, embeddings or conversation data are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { seedLegacySchema } from "../../dashboard/tests/helpers/legacy-chat-schema.mjs";

const root = resolve(import.meta.dirname, "../../dashboard");
const Database = createRequire(join(root, "package.json"))("better-sqlite3");
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

function time(work) {
  const before = process.memoryUsage().heapUsed;
  const peak = process.resourceUsage().maxRSS;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const result = work();
  const ms = performance.now() - start;
  const cost = process.cpuUsage(cpu);
  return { result, ms, cpuMs: (cost.user + cost.system) / 1000,
    peakDeltaMiB: (process.resourceUsage().maxRSS - peak) / 1024,
    heapDeltaMiB: (process.memoryUsage().heapUsed - before) / 2 ** 20 };
}

async function measure(width, control) {
  const dir = mkdtempSync(join(tmpdir(), "breadboard-index-"));
  const db = new Database(join(dir, "test.db"));
  try {
    process.env.BREADBOARD_DATA_DIR = dir;
    process.env.QUARTZ_CONTENT_PATH = join(dir, "quartz");
    process.env.BREADBOARD_LEARN_SOURCE_ROOT = join(root, "src");
    await import("../../dashboard/scripts/learn-worker-import-hook.mjs");
    const { ensureConversationSchema } = await import("../../dashboard/src/lib/conversations/schema.ts");
    const target = pathToFileURL(join(root, "src/lib/conversations/history-recall.ts")).href;
    const hook = registerHooks({ load(url, context, next) {
      if (!control || url !== target) return next(url, context);
      return { format: "module-typescript", source: readFileSync(control, "utf8"), shortCircuit: true };
    } });
    const { syncHistoryIndex } = await import(target).finally(() => hook.deregister());
    const sync = () => syncHistoryIndex(1, db);
    db.pragma("journal_mode=WAL");
    seedLegacySchema(db);
    db.exec("INSERT INTO users VALUES (1,'sample','sample@example.test','x')");
    ensureConversationSchema(db);
    const chat = db.prepare("INSERT INTO conversations (id,public_id,user_id,title) VALUES (?,?,1,'Reading')");
    const add = db.prepare("INSERT INTO conversation_messages " +
      "(id,conversation_id,client_message_id,role,surface,status,order_index,content,created_at,updated_at) " +
      "VALUES (?,?,?,?,'dashboard_terminal','complete',?,?,'2026-01-01 01:00:00','2026-01-01 01:00:00')");
    db.transaction(() => {
      for (let i = 1; i <= 100; i++) chat.run(i, "chat" + i);
      const paragraph = "Lithium ions travel through a separator material between two electrodes. ".repeat(Math.ceil(width / 70));
      for (let i = 1; i <= 10_000; i++) add.run(i, i % 100 + 1, "msg" + i, i % 7 ? "assistant" : "user",
        Math.floor(i / 100), ("sample" + i + " " + paragraph).slice(0, width));
    })();
    db.pragma("wal_checkpoint(TRUNCATE)");
    global.gc();
    const cold = time(sync);
    assert.equal(cold.result, 10_000);
    const match = db.prepare("SELECT count(*) FROM conversation_history_fts WHERE conversation_history_fts MATCH ?").pluck();
    assert.equal(match.get("sample1"), 1);
    global.gc();
    function repeat(expected, prepare) {
      return median(Array.from({ length: 7 }, (_, i) => {
        prepare?.(i);
        const row = time(sync);
        assert.equal(row.result, expected);
        return row.ms;
      }));
    }
    const warmMs = repeat(0);
    const change = db.prepare("UPDATE conversation_messages SET content=?,updated_at=? WHERE id=1");
    const updateMs = repeat(1, i => change.run("changed" + i, "2026-01-02 01:00:0" + i));
    assert.equal(match.get("sample1"), 0);
    assert.equal(match.get("changed6"), 1);
    db.exec("ANALYZE");
    const analyzedMs = repeat(0);
    const update = db.prepare("UPDATE conversation_messages SET updated_at='2027-01-01', content=content || ' x' WHERE id=?");
    const writes = time(db.transaction(() => {
      for (let i = 100; i < 1100; i++) update.run(i);
    }));
    const batch = time(sync);
    assert.equal(batch.result, 1000);
    const size = db.prepare("SELECT sum(pgsize) FROM dbstat WHERE name='idx_conversation_history_updates'").pluck().get();
    return { coldMs: cold.ms, coldCpuMs: cold.cpuMs, coldHeapMiB: cold.heapDeltaMiB,
      peakDeltaMiB: cold.peakDeltaMiB, warmMs, updateMs, analyzedMs,
      thousandWritesMs: writes.ms, thousandIndexMs: batch.ms, extraIndexKiB: (size ?? 0) / 1024 };
  } finally {
    db.close();
    globalThis.db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[2] === "--measure") {
  console.log(JSON.stringify(await measure(Number(process.argv[3]), process.argv[4])));
} else {
  const variants = process.argv[2] ? ["control", "current"] : ["current"];
  for (const width of [512, 4096]) {
    const runs = Object.fromEntries(variants.map(name => [name, []]));
    for (let i = 0; i < 5; i++) {
      for (const name of i % 2 ? [...variants].reverse() : variants) {
        const output = execFileSync(process.execPath, ["--no-warnings", "--expose-gc", import.meta.filename,
          "--measure", String(width), ...(name === "control" ? [resolve(process.argv[2])] : [])],
          { encoding: "utf8", windowsHide: true });
        runs[name].push(JSON.parse(output.trim().split("\n").at(-1)));
      }
    }
    for (const name of variants) {
      const medians = Object.fromEntries(Object.keys(runs[name][0]).map(key => [key, median(runs[name].map(row => row[key]))]));
      console.log(JSON.stringify({ width, name, medians, runs: runs[name] }));
    }
  }
}
