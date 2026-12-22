import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LogManager } from "../src/main/log-manager";

test("linked files cannot become log targets or appear in the crash recovery tail", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-linked-log-"));
  const logs = new LogManager({ logsDir: dir });
  t.after(() => { logs.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const other = path.join(dir, "unrelated");
  fs.writeFileSync(other, "private file contents");
  fs.linkSync(other, path.join(dir, "desktop.log"));
  const writer = logs.forService("desktop");
  writer.write("retained in memory");
  assert.equal(writer.readTail(4).length, 1);
  assert.match(writer.readTail(4)[0]!, /retained in memory/);
  assert.equal(logs.prune(Date.now(), 0), 0);
  assert.equal(fs.readFileSync(other, "utf8"), "private file contents");
});

test("clearing an open diagnostic log preserves a usable append handle", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-clear-log-"));
  const logs = new LogManager({ logsDir: dir });
  t.after(() => { logs.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const writer = logs.forService("desktop");
  writer.write("old evidence");
  assert.ok(logs.prune(Date.now(), 0) > 0);
  assert.equal(fs.statSync(writer.filePath).size, 0);
  writer.write("new evidence");
  assert.match(fs.readFileSync(writer.filePath, "utf8"), /new evidence/);
});

test("writes lines and reads a tail", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-lm-"));
  const logs = new LogManager({ logsDir: dir });
  const writer = logs.forService("svc");
  for (let i = 0; i < 10; i += 1) writer.write(`line-${i}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const tail = writer.readTail(3);
  assert.equal(tail.length, 3);
  assert.match(tail[2] ?? "", /line-9/);
  logs.closeAll();
});

test("redaction hook applies to every line", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-lm-"));
  const logs = new LogManager({
    logsDir: dir,
    redact: (line) => line.replaceAll("supersecret", "[redacted]"),
  });
  const writer = logs.forService("svc");
  writer.write("password=supersecret ok");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const contents = fs.readFileSync(writer.filePath, "utf8");
  assert.ok(!contents.includes("supersecret"));
  assert.ok(contents.includes("[redacted]"));
  logs.closeAll();
});

test("rotates once past the size bound", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-lm-"));
  const logs = new LogManager({ logsDir: dir, maxBytesPerFile: 2_000 });
  const writer = logs.forService("svc");
  for (let i = 0; i < 100; i += 1) writer.write("x".repeat(50));
  await new Promise((resolve) => setTimeout(resolve, 500));
  logs.closeAll();
  assert.ok(fs.existsSync(`${writer.filePath}.1`), "rotated file should exist");
  const active = fs.statSync(writer.filePath).size;
  assert.ok(active < 4_000, `active file should be small after rotation, got ${active}`);
});

test("service ids are sanitized into safe filenames", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-lm-"));
  const logs = new LogManager({ logsDir: dir });
  const writer = logs.forService("../evil/../id");
  assert.ok(writer.filePath.startsWith(dir));
  assert.ok(!writer.filePath.includes(".."));
  logs.closeAll();
});

test("startup reads only the end of an oversized existing log and honors an empty tail request", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-log-tail-"));
  const logs = new LogManager({ logsDir: dir });
  t.after(() => { logs.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, "desktop.log");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 8 * 1024 * 1024);
  fs.appendFileSync(file, "\r\nα\r\n\r\nlast diagnostic\n");
  const writer = logs.forService("desktop");
  const native = require("node:fs") as typeof fs;
  const wholeReads = t.mock.method(native, "readFileSync");
  assert.deepEqual(writer.readTail(2), ["α", "last diagnostic"]);
  assert.equal(wholeReads.mock.callCount(), 0);
  assert.deepEqual(writer.readTail(0), []);
});

test("the logger resumes writing after its directory returns and a closed writer stays closed", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-log-reopen-"));
  const dir = path.join(root, "logs");
  fs.writeFileSync(dir, "temporary blocker");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = new LogManager({ logsDir: dir });
  t.after(() => logs.closeAll());
  const writer = logs.forService("desktop");
  writer.write("unavailable");
  assert.match(writer.readTail(1)[0] ?? "", /unavailable$/);
  assert.equal(logs.prune(), 0);
  fs.unlinkSync(dir);
  assert.equal(logs.prune(), 0);
  await new Promise(resolve => setTimeout(resolve, 1100));
  writer.write("reconnected");
  assert.match(fs.readFileSync(writer.filePath, "utf8"), /unavailable\r?\n.*reconnected/);
  assert.match(writer.readTail(1)[0] ?? "", /reconnected$/);
  writer.close();
  writer.write("after close");
  assert.match(writer.readTail(1)[0] ?? "", /reconnected$/);
});

test("a failed rotation preserves the previous diagnostics and retries when the destination becomes available", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-log-rotate-"));
  const logs = new LogManager({ logsDir: dir, maxBytesPerFile: 120 });
  t.after(() => { logs.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const writer = logs.forService("desktop");
  writer.write("important details from the previous failure");
  const previous = fs.readFileSync(writer.filePath, "utf8");
  fs.mkdirSync(writer.filePath + ".1");
  writer.write("new details that need a rotation");
  assert.equal(fs.readFileSync(writer.filePath, "utf8"), previous);
  assert.match(writer.readTail(1)[0] ?? "", /need a rotation$/);
  fs.rmdirSync(writer.filePath + ".1");
  await new Promise(resolve => setTimeout(resolve, 1100));
  writer.write("recovered after the lock");
  assert.equal(fs.readFileSync(writer.filePath + ".1", "utf8"), previous);
  assert.match(fs.readFileSync(writer.filePath, "utf8"), /need a rotation\r?\n.*after the lock/);
  assert.match(writer.readTail(1)[0] ?? "", /after the lock$/);
});

test("a single oversized event and a failing redactor cannot overflow the log or write unredacted input", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-log-bound-"));
  const logs = new LogManager({ logsDir: dir, maxBytesPerFile: 150, redact(line) {
    if (line.includes("private-test-value")) throw new Error("test redactor failed");
    return line;
  } });
  t.after(() => { logs.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const writer = logs.forService("desktop");
  writer.write("🙂".repeat(90));
  assert.ok(fs.statSync(writer.filePath).size <= 150);
  assert.doesNotThrow(() => writer.write("private-test-value"));
  assert.doesNotMatch(fs.readFileSync(writer.filePath, "utf8"), /private-test-value/);
  writer.write("normal event");
  assert.match(writer.readTail(1)[0] ?? "", /normal event$/);
});
