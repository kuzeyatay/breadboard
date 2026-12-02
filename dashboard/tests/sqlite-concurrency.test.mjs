import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import {
  SQLITE_BUSY_TIMEOUT_MS,
  configureSqliteConcurrency,
  withSqliteWrite,
} from "../src/lib/sqlite-concurrency.ts";

test("a competing writer leaves queued writes ordered and cancellable while reads continue", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-write-queue-"));
  const file = path.join(directory, "test.db");
  const database = new Database(file);
  const holder = new Database(file);
  t.after(() => { holder.close(); database.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  configureSqliteConcurrency(database);
  database.pragma("busy_timeout = 1500");
  database.exec("CREATE TABLE edits(value TEXT)");
  holder.exec("BEGIN IMMEDIATE");
  const write = (value, signal) => withSqliteWrite(database, () => {
    assert.equal(database.pragma("busy_timeout", { simple: true }), 1500);
    database.prepare("INSERT INTO edits(value) VALUES(?)").run(value);
    return value;
  }, signal);
  const controller = new AbortController();
  const first = write("first");
  const skipped = assert.rejects(write("cancelled", controller.signal), { name: "AbortError" });
  const last = write("last");
  controller.abort();
  assert.equal(database.pragma("busy_timeout", { simple: true }), 1500);
  assert.equal(database.prepare("SELECT count(*) FROM edits").pluck().get(), 0);
  await new Promise(resolve => setTimeout(resolve, 65));
  holder.exec("COMMIT");
  await skipped;
  assert.deepEqual(await Promise.all([first, last]), ["first", "last"]);
  assert.deepEqual(database.prepare("SELECT value FROM edits ORDER BY rowid").pluck().all(), ["first", "last"]);
  let executions = 0;
  await assert.rejects(withSqliteWrite(database, () => {
    executions++;
    database.exec("DELETE FROM edits");
    throw Object.assign(new Error("body failed"), { code: "SQLITE_BUSY" });
  }), /body failed/);
  assert.equal(executions, 1);
  assert.equal(database.prepare("SELECT count(*) FROM edits").pluck().get(), 2);
  holder.exec("BEGIN IMMEDIATE");
  database.pragma("busy_timeout = 65");
  await assert.rejects(write("expired"), { code: "SQLITE_BUSY", status: 503 });
  assert.equal(database.pragma("busy_timeout", { simple: true }), 65);
});

test("shared SQLite configuration enables WAL with a bounded busy timeout", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-sqlite-"));
  const filename = path.join(directory, "brain.db");
  const database = new Database(filename);
  try {
    configureSqliteConcurrency(database);
    assert.equal(database.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(
      database.pragma("busy_timeout", { simple: true }),
      SQLITE_BUSY_TIMEOUT_MS,
    );
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a Learn-style progress write is not blocked by an active status reader", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-wal-"));
  const filename = path.join(directory, "brain.db");
  const setup = new Database(filename);
  const reader = new Database(filename);
  const writer = new Database(filename);
  try {
    configureSqliteConcurrency(setup);
    setup.exec("CREATE TABLE learn_jobs (id TEXT PRIMARY KEY, progress_percent INTEGER NOT NULL)");
    setup.prepare("INSERT INTO learn_jobs VALUES (?, ?)").run("job-1", 3);
    configureSqliteConcurrency(reader);
    configureSqliteConcurrency(writer);

    reader.exec("BEGIN");
    assert.equal(
      reader.prepare("SELECT progress_percent FROM learn_jobs WHERE id = ?").get("job-1")
        .progress_percent,
      3,
    );

    assert.doesNotThrow(() => {
      writer
        .prepare("UPDATE learn_jobs SET progress_percent = ? WHERE id = ?")
        .run(10, "job-1");
    });
    assert.equal(writer.prepare("SELECT progress_percent FROM learn_jobs WHERE id = ?").get("job-1").progress_percent, 10);

    // The open reader retains its original snapshot until it ends the status
    // read, proving the writer succeeded without corrupting reader isolation.
    assert.equal(
      reader.prepare("SELECT progress_percent FROM learn_jobs WHERE id = ?").get("job-1")
        .progress_percent,
      3,
    );
    reader.exec("COMMIT");
    assert.equal(
      reader.prepare("SELECT progress_percent FROM learn_jobs WHERE id = ?").get("job-1")
        .progress_percent,
      10,
    );
  } finally {
    if (reader.inTransaction) reader.exec("ROLLBACK");
    writer.close();
    reader.close();
    setup.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
