import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runRequestedStorageCompaction } from "../src/main/storage-compaction";
import { readStorageCompaction, requestStorageCompaction } from "../src/shared/storage-compaction";

test("losing the compaction receipt keeps the database owner fenced until its process closes", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-owner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  requestStorageCompaction(root);
  t.mock.method(fs.promises, "statfs", async () => ({ bavail: 1_000_000, bsize: 4096 }));
  const events: string[] = [];
  const processEvents = new EventEmitter();
  const child = Object.assign(processEvents, {
    pid: 1234, stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { events.push("signalled"); processEvents.emit("error", new Error("signal refused")); return false; },
  });
  let spawned!: () => void;
  const launched = new Promise<void>(resolve => { spawned = resolve; });
  t.mock.method(childProcess, "spawn", () => { spawned(); return child; });
  const work = runRequestedStorageCompaction({
    dataRoot: root, runtimeRoot: root, appRoot: root, binDir: root, idle: () => true,
    async quiesce() { return { workers: 0, leases: 0 }; }, async resume() {},
    async stop() { return true; }, async restart() { events.push("restart"); },
  });
  await launched;
  try {
    assert.doesNotThrow(() => child.stderr.emit("error", new Error("diagnostics closed")));
    assert.doesNotThrow(() => child.stdout.emit("error", new Error("receipt unavailable")));
    await setImmediate();
    assert.deepEqual(events, ["signalled"]);
  } finally { child.emit("close", 1); await work; }
  assert.deepEqual(events, ["signalled", "restart"]);
  assert.equal(readStorageCompaction(root)?.phase, "deferred");
});
