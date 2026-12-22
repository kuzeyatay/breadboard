// Compare finite scheduler workers in fresh Node processes against an empty,
// disposable installation. Includes module loading, SQLite and child startup.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { executeRuntimeV2BackgroundRequest } from "../../dashboard/scripts/runtime-v2-background-executor.mjs";

// A completed delegation remains in the scheduler's two-day lookup window.
const settled = process.argv[2] === "--settled";
const reviews = process.argv[2] === "--reviews";
const operations = settled ? ["scheduled-chats"] : reviews ? ["review-scheduler"]
  : ["scheduled-chats", "review-scheduler", "caldav-sync", "calendar-reminders"];
const operation = process.argv[settled || reviews ? 3 : 2];
if (operation) {
  assert(operations.includes(operation));
  assert(process.env.BREADBOARD_DATA_DIR?.startsWith(join(tmpdir(), "breadboard-idle-worker-")));
  const sourceRoot = resolve(import.meta.dirname, "../../dashboard/src");
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = sourceRoot;
  process.env.BREADBOARD_LEARN_WORKER_DASHBOARD_ROOT = resolve(sourceRoot, "..");
  process.env.BREADBOARD_REPO_ROOT = resolve(sourceRoot, "../..");
  process.env.QUARTZ_CONTENT_PATH = join(process.env.BREADBOARD_DATA_DIR, "quartz", "content");
  await import("../../dashboard/scripts/learn-worker-import-hook.mjs");
  const result = await executeRuntimeV2BackgroundRequest({
    request: { protocolVersion: 1, operation },
    executionScope: { userId: null, gardenId: null, conversationId: null },
    sourceRoot,
  });
  assert.equal(result.operation, operation);
  for (const [key, value] of Object.entries(result)) {
    if (reviews && key === "considered") continue;
    if (key !== "operation") assert.deepEqual(value, key === "errors" ? [] : 0);
  }
  process.once("beforeExit", () => {
    const { user, system } = process.cpuUsage();
    console.log(JSON.stringify({ operation, cpuMs: (user + system) / 1000, peakKiB: process.resourceUsage().maxRSS,
      considered: reviews ? result.considered : undefined }));
  });
} else {
  const dir = mkdtempSync(join(tmpdir(), "breadboard-idle-worker-"));
  try {
    const env = { ...process.env, BREADBOARD_DATA_DIR: dir };
    const runs = [];
    for (let pass = 0; pass <= 5; pass++) {
      for (const op of operations) {
        const start = performance.now();
        const child = spawnSync(process.execPath, [import.meta.filename, ...(settled || reviews ? [process.argv[2]] : []), op],
          { env, encoding: "utf8", windowsHide: true, timeout: 60000 });
        assert.equal(child.status, 0, child.error?.message ?? child.stderr);
        const row = JSON.parse(child.stdout.trim().split("\n").at(-1));
        assert.equal(row.operation, op);
        if (reviews) assert.equal(row.considered, pass ? 1 : 0);
        if ((settled || reviews) && !pass) {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(join(dir, "database", "brain.db"));
          try {
            db.exec(reviews ? `
              INSERT INTO users (username,email,password_hash) VALUES ('example','test@example.test','unused');
              INSERT INTO review_user_settings (user_id,channel,send_hour) VALUES (1,'telegram',0);
              INSERT INTO review_gardens (user_id,garden_slug,enabled) VALUES (1,'qa',1);
              INSERT INTO review_cards (user_id,garden_slug,page_slug,question,answer,due)
                VALUES (1,'qa','lesson','example','sample','2999-01-01T00:00:00.000Z');
            ` : `
              INSERT INTO users (username,email,password_hash) VALUES ('example','test@example.test','unused');
              INSERT INTO conversations (public_id,user_id,title) VALUES ('qa',1,'Example');
              INSERT INTO conversation_messages(conversation_id,client_message_id,role,surface,status,order_index,content,metadata) VALUES
                (1,'delegation','assistant','dashboard_terminal','complete',0,'Done',
                  '{"delegatedAgentRun":true,"externalAgentOutcome":"completed","externalAgentRun":{"kind":"deep_research","runId":"job_local","query":"q","output":"report"}}'),
                (1,'returned','user','dashboard_terminal','complete',1,'<!-- agent-launch-result:delegation -->',NULL);
            `);
          } finally { db.close(); }
        }
        if (pass) runs.push({ ...row, elapsedMs: performance.now() - start });
      }
    }
    const cases = operations.map(op => {
      const group = runs.filter(row => row.operation === op);
      const median = key => group.map(row => row[key]).sort((a,b) => a - b)[2];
      return { operation: op, cpuMs: median("cpuMs"), elapsedMs: median("elapsedMs"),
        peakKiB: median("peakKiB"), runs: group };
    });
    console.log(JSON.stringify({ node: process.version, settled, reviews, cases }, null, 2));
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
