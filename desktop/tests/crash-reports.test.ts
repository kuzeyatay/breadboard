import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { CrashReports, rendererCategory, runtimeFailureEvidence } from "../src/main/crash-reports";

function setup(t: TestContext) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "bb-reports-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(parent, "Crashpad");
  const windowsDumps = path.join(parent, "WER");
  fs.mkdirSync(windowsDumps);
  const reports = new CrashReports({ root, windowsDumps, version: "test" });
  const read = () => fs.readFileSync(path.join(reports.directory, reports.recent()[0]!), "utf8");
  return { root, reports, read, windowsDumps };
}

function dump(pid: number, when = Date.now()) {
  const data = Buffer.alloc(300);
  data.write("MDMP");
  data.writeUInt32LE(0xa793, 4);
  data.writeUInt32LE(2, 8);
  data.writeUInt32LE(32, 12);
  data.writeUInt32LE(Math.floor(when / 1000), 20);
  [15, 12, 64, 4, 112, 80].forEach((value, i) => data.writeUInt32LE(value, 32 + 4 * i));
  data.writeUInt32LE(12, 64);
  data.writeUInt32LE(1, 68);
  data.writeUInt32LE(pid, 72);
  data.writeUInt32LE(1, 80);
  data.writeUInt32LE(200, 104);
  data.writeUInt32LE(data.write("breadboard-runtime.exe", 204, "utf16le"), 200);
  return data;
}

test("a fatal JS report is synchronous and omits messages, full paths and URLs", t => {
  const { reports, read } = setup(t);
  reports.record({ process: "desktop", reason: "uncaughtException", pid: 12,
    stack: "Error: secret\n    at crash (C:\\Private\\main.js:13:52)\n    at https://localhost/?secret" });
  const text = read();
  assert.deepEqual(JSON.parse(text).stack, ["main.js:13:52"]);
  assert.doesNotMatch(text, /secret|Private|localhost/);
  assert.equal(runtimeFailureEvidence("memory allocation of 1048284 bytes failed"), "Memory allocation failed for 1048284 bytes");
  assert.equal(runtimeFailureEvidence("not public"), undefined);
});

test("renderer reports preserve a committed PID and a page category without browsing data", t => {
  const { reports, read } = setup(t);
  const dashboard = "http://127.0.0.1:56000/dashboard";
  const page = Object.assign(new EventEmitter(), {
    id: 77, getOSProcessId: (): number => 313, getURL: (): string => dashboard,
  });
  const contents = page as unknown as WebContents;
  reports.observeRenderer(contents, () => dashboard);
  page.emit("did-navigate");
  page.getURL = () => "http://127.0.0.1:56000/spaces/edit?file=secret";
  page.getOSProcessId = () => 431;
  page.emit("did-navigate-in-page", {}, page.getURL(), true);
  page.getURL = () => "https://private.invalid/garden/someone";
  page.getOSProcessId = () => 0;
  page.emit("did-navigate-in-page", {}, page.getURL(), false);
  page.emit("render-process-gone");
  reports.recordRenderer(contents, "crashed", 14);
  const result = JSON.parse(read());
  assert.equal(result.contentsId, 77);
  assert.equal(result.pid, 431);
  assert.equal(result.page, "spaces");
  assert.doesNotMatch(read(), /private|secret|someone|127\.0\.0\.1/);
  assert.equal(rendererCategory(page.getURL(), dashboard), "other");
  assert.equal(rendererCategory("http://127.0.0.1:56000/garden/secret", dashboard), "garden");
  assert.equal(rendererCategory("http://127.0.0.1:56000/pdf", dashboard), "viewer");
  assert.equal(rendererCategory("invalid", dashboard), "other");
});

test("a Runtime failure retains matching Windows dump bytes and a linked metadata report", async t => {
  const { reports, windowsDumps, read } = setup(t);
  const bytes = dump(123);
  const source = path.join(windowsDumps, "breadboard-runtime.exe.123.dmp");
  fs.writeFileSync(source, bytes);
  let resolve!: (hash: string) => void;
  const fingerprint = new Promise<string>(done => { resolve = done; });
  const evidence: string[] = [];
  reports.record({ process: "runtime", reason: "abnormal-exit", pid: 123, phase: "ready", exitCode: 70, evidence }, fingerprint);
  for (let i = 0; i < 100 && !JSON.parse(read()).minidump; i++) await delay(20);
  evidence.push("Rust panic");
  resolve("a".repeat(64));
  await fingerprint;
  const report = JSON.parse(read());
  assert.equal(report.minidump.pid, 123);
  assert.deepEqual(report.evidence, ["Rust panic"]);
  assert.equal(report.runtimeSha256, "a".repeat(64));
  assert.equal(report.exitCode, 70);
  assert.deepEqual(fs.readFileSync(path.join(reports.directory, report.dump)), bytes);
  assert.deepEqual(fs.readFileSync(source), bytes);
  assert.equal(reports.recent().length, 1);
});

test("stale, malformed and different-process dumps do not suppress the exit report", async t => {
  const { reports, windowsDumps } = setup(t);
  for (const [i, bytes] of [dump(42), Buffer.from("MDMP"), dump(3, Date.now() - 600_000)].entries()) {
    fs.writeFileSync(path.join(windowsDumps, "breadboard-runtime.exe." + (i + 1) + ".dmp"), bytes);
    reports.record({ process: "runtime", reason: "abnormal-exit", pid: i + 1 });
  }
  await delay(150);
  assert.equal(reports.recent().length, 3);
  assert.ok(fs.readdirSync(reports.directory).every(name => name.endsWith(".json")));
});

test("startup recognizes a previous Electron dump once and only prunes its own summaries", async t => {
  const { root, reports, read } = setup(t);
  const dir = path.join(root, "reports");
  fs.mkdirSync(dir, { recursive: true });
  const original = path.join(dir, "cafefeed-aaaa-bbbb-cccc-111111111111.dmp");
  fs.writeFileSync(original, dump(42));
  await reports.refresh();
  await reports.refresh();
  assert.equal(reports.recent().length, 1);
  assert.equal(JSON.parse(read()).minidump.pid, 42);
  const other = path.join(reports.directory, "personal.json");
  fs.writeFileSync(other, "keep");
  fs.utimesSync(other, 1, 1);
  const old = path.join(reports.directory, "1111111111111-runtime-eeeeeeee-aaaa-bbbb-cccc-111111111111.json");
  fs.writeFileSync(old, "{}");
  fs.utimesSync(old, 1, 1);
  await reports.refresh();
  assert.ok(!fs.existsSync(old));
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
  assert.ok(fs.existsSync(original));
});

test("unavailable crash storage does not prevent startup or emergency cleanup", async t => {
  const { root, reports } = setup(t);
  fs.writeFileSync(root, "not a directory");
  await reports.refresh();
  reports.record({ process: "runtime", reason: "abnormal-exit", pid: 11 });
  assert.deepEqual(reports.recent(), []);
});
