import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { CrashReports, desktopFailure, isCrashBundleFile, rendererCategory, runtimeFailureEvidence } from "../src/main/crash-reports";
import { IPC_CHANNELS } from "../src/shared/ipc-contract";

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

function electronDump(pid: number, when: number, code: number, executable = "Breadboard.exe") {
  const data = Buffer.alloc(512);
  dump(pid, when).copy(data);
  data.writeUInt32LE(3, 8);
  data.copy(data, 280, 64, 76);
  data.writeUInt32LE(280, 40);
  data.writeUInt32LE(data.write(executable, 204, "utf16le"), 200);
  [6, 168, 320].forEach((value, i) => data.writeUInt32LE(value, 56 + 4 * i));
  data.writeUInt32LE(code, 328);
  return data;
}

function nativeDump(pid: number, when: number, code: number, executable: string, started: number) {
  const data = Buffer.alloc(4096);
  electronDump(pid, when, code).copy(data);
  data.writeUInt32LE(24, 36);
  data.writeUInt32LE(24, 280);
  data.writeUInt32LE(3, 284);
  data.writeUInt32LE(Math.floor(started / 1000), 292);
  data.writeUInt32LE(512, 104);
  data.writeUInt32LE(data.write(executable, 516, "utf16le"), 512);
  return data;
}

test("malformed exception fields cannot suppress the report or add custom error names and codes", t => {
  const { reports, read } = setup(t);
  const error = Object.assign(new Error("secret"), { name: "private-name", code: "private-code", stack: {} });
  const { report } = desktopFailure(error);
  assert.deepEqual(report, { errorKind: "Error" });
  reports.record({ process: "desktop", reason: "startup-failed", ...report, stack: {} as string });
  const text = read();
  assert.deepEqual(JSON.parse(text).stack, []);
  assert.doesNotMatch(text, /private|secret/);
});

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

test("worker reports allow only the fixed diagnostic vocabulary", () => {
  const classify = (detail: string) => runtimeFailureEvidence("[worker-dispatcher] " + detail);
  const shutdown = (detail: string) => runtimeFailureEvidence("breadboard-runtime: Runtime V2 engine shutdown failed: " + detail);
  assert.equal(shutdown("database is locked"), "Runtime database busy");
  assert.equal(shutdown("database or disk is full"), "Runtime disk full");
  assert.equal(shutdown("database is locked by /private/path"), "Service controller shutdown failed");
  assert.equal(classify("dispatch loop ended the generation: scheduler: disk full"),
    "Worker scheduler failed (disk full)");
  assert.equal(classify("worker lane private-job ended the generation: retained pending-worker-event authority"),
    "Worker retained pending-worker-event authority");
  assert.equal(classify("resident worker event read failed: authoritative process supervisor control failed | caused by: private"),
    "Supervisor control failed");
  assert.equal(runtimeFailureEvidence("breadboard-runtime:   caused by [1]: a required Runtime service dependency lease could not be reconciled"),
    "Service dependency release failed");
  assert.equal(classify("input cleanup: private name"), undefined);
  assert.equal(classify("private name: disk full"), undefined);
  assert.equal(classify("input cleanup: disk full /private/path"), undefined);
  assert.equal(classify("retained private-name authority"), undefined);
  assert.equal(classify("unrecognized: xauthoritative process supervisor control failed"), undefined);
});

test("startup and exit reports distinguish the observed Runtime failures without exposing paths", () => {
  const classify = (detail: string) => runtimeFailureEvidence("breadboard-runtime: " + detail);
  assert.equal(classify("  caused by [1]: the trusted worker registry rejected dispatcher state"),
    "Worker registry rejected dispatcher state");
  assert.equal(classify("  caused by [2]: trusted filesystem operation failed"), "Runtime filesystem unavailable");
  assert.equal(classify("  caused by [3]: private/path/secret (os error 2)"),
    process.platform === "win32" ? "Runtime file missing" : undefined);
  assert.equal(classify("  caused by [3]: private text (os error 62001)"), undefined);
  assert.equal(classify("  caused by [3]: private text (os error 32) private"), undefined);
  assert.equal(classify("Runtime V2 engine shutdown failed: runtime time moved backwards from 90000 to 89999"),
    "Service time moved backwards");
  assert.equal(classify("Runtime V2 engine shutdown failed: unknown private message"), "Service controller shutdown failed");
  assert.equal(classify("service engine preparation detail: the service controller failed: required service dashboard did not become ready"),
    "Dashboard did not become ready");
  assert.equal(classify("service engine preparation detail: required service private did not become ready"), undefined);
  assert.equal(classify("service engine preparation detail: the service controller violated a lifecycle invariant: durable store contained an unregistered service"),
    "Unregistered service in Runtime database");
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

test("the IPC reply trace contains only recent counts for the requesting document", t => {
  const { root } = setup(t);
  const reports = new CrashReports({ root, version: "test" });
  let pid = 1234;
  const origin = "http://127.0.0.1:56000";
  const page = Object.assign(new EventEmitter(), {
    id: 21, getOSProcessId: () => pid, getURL: () => origin + "/terminal?q=secret",
  });
  const contents = page as unknown as WebContents;
  reports.observeRenderer(contents, () => origin);
  page.emit("dom-ready");
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  reports.noteCollectionReply(contents, "bookmarks", 9);
  time += 20_000;
  reports.noteCollectionReply(contents, "history-suggestions", 499);
  reports.noteCollectionReply(contents, "history-suggestions", 500);
  reports.noteCollectionReply(contents, "history", Infinity);
  reports.noteCollectionReply(contents, "secret" as "tabs", 5);
  time += 8;
  reports.noteCollectionReply(contents, "tabs", 3);
  pid = 2345;
  reports.noteCollectionReply(contents, "downloads", 1);
  reports.recordRenderer(contents, "oom", -536870904);
  const readAll = () => reports.recent().map(file =>
    JSON.parse(fs.readFileSync(path.join(reports.directory, file), "utf8")));
  assert.deepEqual(readAll()[0].recentCollectionReplies, [
    { collection: "tabs", rows: 3, ageMs: 0 },
    { collection: "history-suggestions", rows: 500, ageMs: 8 },
  ]);
  page.emit("did-navigate");
  reports.noteCollectionReply(contents, "history", 9000);
  page.emit("did-navigate");
  reports.recordRenderer(contents, "crashed", 1);
  assert.equal(readAll().find(entry => entry.pid === pid).recentCollectionReplies, undefined);
  assert.doesNotMatch(JSON.stringify(readAll()), /secret|127\.0\.0\.1/);
});

test("a recent heap measurement describes every affected page and is forgotten after process loss", async t => {
  const { root } = setup(t);
  const reports = new CrashReports({ root, version: "test", memorySaverActive: true });
  const origin = "http://127.0.0.1:56000";
  const page = Object.assign(new EventEmitter(), {
    id: 8, getOSProcessId: () => 99, getURL: () => origin + "/terminal?q=secret",
    ipc: new EventEmitter(), mainFrame: {},
  });
  const other = Object.assign(new EventEmitter(), {
    id: 9, getOSProcessId: () => 99, getURL: () => origin + "/ai-tabs/private",
  });
  for (const candidate of [page, other]) {
    reports.observeRenderer(candidate as unknown as WebContents, () => origin);
    candidate.emit("dom-ready");
  }
  page.ipc.emit(IPC_CHANNELS.heapUsage, { sender: page, senderFrame: page.mainFrame },
    "private-token", { usedKiB: 230123, limitKiB: 265216, private: "secret" });
  page.ipc.emit(IPC_CHANNELS.heapUsage, { sender: page, senderFrame: {} },
    "invalid", { usedKiB: 3, limitKiB: 4 });
  page.emit("render-process-gone");
  reports.recordRenderer(other as unknown as WebContents, "oom", -536870904);
  const readAll = () => reports.recent().map(file =>
    JSON.parse(fs.readFileSync(path.join(reports.directory, file), "utf8")));
  const first = readAll()[0];
  assert.equal(first.page, "ai");
  assert.equal(first.lastRendererHeap.usedKiB, 230123);
  assert.equal(first.lastRendererHeap.limitKiB, 265216);
  assert.equal(first.memorySaverActive, true);
  assert.ok(first.freePhysicalBytes >= 0);
  await new Promise<void>(resolve => setImmediate(resolve));
  reports.recordRenderer(page as unknown as WebContents, "crashed", 1);
  const second = readAll().find(entry => entry.contentsId === 8);
  assert.equal(second.page, "terminal");
  assert.equal(second.pid, undefined);
  assert.equal(second.lastRendererHeap, undefined);
  assert.doesNotMatch(JSON.stringify(readAll()), /secret|private|127\.0\.0\.1/);
});

test("a later launch reconnects matching exits even when the dump arrived first and ptype is missing", async t => {
  const { root, reports } = setup(t);
  const pending = path.join(root, "pending");
  const completed = path.join(root, "reports");
  for (const dir of [pending, completed]) fs.mkdirSync(dir, { recursive: true });
  const name = "cafefeed-aaaa-bbbb-cccc-111111111111.dmp";
  const when = Date.now();
  const code = 0xe0000008;
  fs.writeFileSync(path.join(pending, name), electronDump(42, when, code));
  await reports.refresh();
  const summary = path.join(reports.directory, reports.recent()[0]!);
  assert.equal(JSON.parse(fs.readFileSync(summary, "utf8")).process, "electron");
  const record = (pid: number, exitCode: number, contentsId: number) =>
    reports.record({ process: "renderer", reason: "oom", contentsId, pid, exitCode });
  record(42, code | 0, 7);
  record(42, code | 0, 8);
  const good = reports.recent().filter(file => file.includes("-renderer-"));
  record(123, code | 0, 9);
  record(42, 17, 10);
  const metadata = { process: "renderer", pid: 42, exitCode: code };
  for (const [time, bad] of [[when - 90_000, ""], [when + 2, "x".repeat(34_000)]] as const) {
    fs.writeFileSync(path.join(reports.directory, time + "-renderer-aaaaeeee-aaaa-bbbb-cccc-111111111111.json"),
      JSON.stringify({ ...metadata, occurredAt: new Date(time).toISOString(), bad }));
  }
  fs.renameSync(path.join(pending, name), path.join(completed, name));
  const next = new CrashReports({ root, version: "later" });
  await next.refresh();
  const result = JSON.parse(fs.readFileSync(summary, "utf8"));
  assert.equal(result.process, "renderer");
  assert.equal(result.minidump.processType, null);
  assert.equal(result.dump, path.join("..", "reports", name));
  assert.deepEqual(result.relatedReports, good);
  const modified = fs.statSync(summary).mtimeMs;
  await next.refresh();
  assert.equal(fs.statSync(summary).mtimeMs, modified);
  const otherName = "aaaaeeee-aaaa-bbbb-cccc-111111111111.dmp";
  fs.writeFileSync(path.join(completed, otherName), electronDump(42, when, code, "unrelated.exe"));
  await next.refresh();
  const unrelated = next.recent().find(file => file.includes("-electron-aaaaeeee"))!;
  assert.equal(JSON.parse(fs.readFileSync(path.join(next.directory, unrelated), "utf8")).relatedReports, undefined);
});

test("a browser snapshot is distinguished from a confirmed renderer exit with the same code", async t => {
  const { root, reports } = setup(t);
  const dir = path.join(root, "reports");
  fs.mkdirSync(dir, { recursive: true });
  const when = Date.now();
  for (const [index, type] of ["browser", "renderer"].entries()) {
    const data = Buffer.alloc(640);
    electronDump(42 + index, when, 0x0517a7ed).copy(data);
    data.writeUInt32LE(4, 8);
    [0x43500001, 52, 512].forEach((value, i) => data.writeUInt32LE(value, 68 + 4 * i));
    data.writeUInt32LE(1, 512);
    data.writeUInt32LE(12, 548);
    data.writeUInt32LE(576, 552);
    [1, 592, 608].forEach((value, i) => data.writeUInt32LE(value, 576 + 4 * i));
    data.writeUInt32LE(data.write("ptype", 596), 592);
    data.writeUInt32LE(data.write(type, 612), 608);
    fs.writeFileSync(path.join(dir, index + "afefeed-aaaa-bbbb-cccc-111111111111.dmp"), data);
  }
  reports.record({ process: "renderer", reason: "crashed", exitCode: 2, pid: 43 });
  const renderer = reports.recent()[0]!;
  await reports.refresh();
  const file = (index: number) => path.join(reports.directory,
    reports.recent().find(name => name.includes("-electron-" + index + "afefeed"))!);
  const snapshot = JSON.parse(fs.readFileSync(file(0), "utf8"));
  const forced = JSON.parse(fs.readFileSync(file(1), "utf8"));
  assert.equal(snapshot.captureKind, "diagnostic-snapshot");
  assert.equal(snapshot.exitStatus, "unknown");
  assert.equal(snapshot.relatedReports, undefined);
  assert.deepEqual(forced.relatedReports, [renderer]);
  assert.equal(forced.captureKind, undefined);
  delete snapshot.captureKind;
  delete snapshot.exitStatus;
  fs.writeFileSync(file(0), JSON.stringify(snapshot));
  await reports.refresh();
  assert.equal(JSON.parse(fs.readFileSync(file(0), "utf8")).captureKind, "diagnostic-snapshot");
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

test("Runtime stack snapshots require a filtered dump and the original reporting thread", async t => {
  const { root, reports, read } = setup(t);
  const paths = { runtimeRoot: path.join(root, "Program"), dataRoot: path.join(root, "Data") };
  const executable = path.join(paths.runtimeRoot, "bin", "breadboard-runtime.exe");
  const slot = path.join(paths.dataRoot, "runtime-v2", "last-runtime-fault.dmp");
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  fs.mkdirSync(reports.directory, { recursive: true });
  const when = Date.now() - 13_000, runtimeStartedAtMs = when - 100_000;
  const stem = when + "-runtime-aaaaeeee-aaaa-bbbb-cccc-111111111111";
  fs.writeFileSync(path.join(reports.directory, stem + ".json"), JSON.stringify({
    occurredAt: new Date(when).toISOString(), process: "runtime", reason: "abnormal-exit",
    pid: 123, runtimeStartedAtMs, exitCode: 70, phase: "ready",
  }));
  const bytes = nativeDump(123, when, 0, executable, runtimeStartedAtMs);
  bytes.writeUInt32LE(4, 8);
  bytes.writeUInt32LE(0x221008, 24); // filtered stacks with AVX context
  [0x42420001, 12, 320, 3, 52, 2048].forEach((value, i) => bytes.writeUInt32LE(value, 56 + 4 * i));
  [1, 299, 2].forEach((value, i) => bytes.writeUInt32LE(value, 320 + 4 * i));
  bytes.writeUInt32LE(1, 2048);
  bytes.writeUInt32LE(299, 2052);
  [64, 2304, 64, 2368].forEach((value, i) => bytes.writeUInt32LE(value, 2084 + 4 * i));
  // No WER folder is configured. The local writer must work independently.
  reports.observeServices(paths, executable);
  for (const [at, bad] of [[24, 0x2100a], [24, 0], [320, 2], [324, 77], [328, 4], [2084, 0], [2096, 4096]] as const) {
    const invalid = Buffer.from(bytes);
    invalid.writeUInt32LE(bad, at);
    fs.writeFileSync(slot, invalid);
    await reports.refresh();
    assert.equal(JSON.parse(read()).dump, undefined);
    assert.ok(fs.existsSync(slot));
  }
  fs.writeFileSync(slot, bytes);
  // Windows may allow reading the old JSON but prevent replacing it.
  const nativeFs: typeof fs = require("node:fs");
  const rename = nativeFs.renameSync;
  const locked = t.mock.method(nativeFs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path.join(reports.directory, stem + ".json")) {
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    }
    rename(from, to);
  });
  try { await reports.refresh(); } finally { locked.mock.restore(); }
  assert.equal(JSON.parse(read()).dump, undefined);
  assert.deepEqual(fs.readFileSync(slot), bytes);
  assert.deepEqual(fs.readFileSync(path.join(reports.directory, stem + ".dmp")), bytes);
  await reports.refresh();
  const summary = JSON.parse(read());
  assert.equal(summary.captureKind, "runtime-stack-snapshot");
  assert.equal(summary.minidump.threadId, 299);
  assert.equal(summary.minidump.runtimeFault, "service-controller");
  assert.equal(summary.minidump.exceptionCode, null);
  assert.deepEqual(fs.readFileSync(path.join(reports.directory, summary.dump)), bytes);
  assert.ok(!fs.existsSync(slot));

  // Replay an interrupted publish where the next process has replaced the
  // transfer file. Validate the existing copy and leave the new slot intact.
  delete summary.dump;
  delete summary.captureKind;
  delete summary.minidump;
  fs.writeFileSync(path.join(reports.directory, stem + ".json"), JSON.stringify(summary));
  const later = Buffer.from(bytes);
  later.writeUInt32LE(124, 288);
  fs.writeFileSync(slot, later);
  fs.writeFileSync(path.join(reports.directory, stem + ".dmp"), later);
  await reports.refresh();
  assert.equal(JSON.parse(read()).dump, undefined);
  fs.writeFileSync(path.join(reports.directory, stem + ".dmp"), bytes);
  await reports.refresh();
  assert.equal(JSON.parse(read()).captureKind, "runtime-stack-snapshot");
  assert.deepEqual(fs.readFileSync(slot), later);
});

test("a late Runtime dump is joined on next launch using the executable, start, exit and PID", async t => {
  const { root, reports, windowsDumps, read } = setup(t);
  const paths = { runtimeRoot: path.join(root, "Program"), dataRoot: path.join(root, "Data") };
  const executable = path.join(paths.runtimeRoot, "bin", "breadboard-runtime.exe");
  const when = Date.now() - 13_000;
  const runtimeStartedAtMs = when - 240_000;
  const code = 0xc0000005;
  const stem = when + "-runtime-aaaaeeee-aaaa-bbbb-cccc-111111111111";
  fs.mkdirSync(reports.directory, { recursive: true });
  fs.writeFileSync(path.join(reports.directory, stem + ".json"), JSON.stringify({
    occurredAt: new Date(when).toISOString(), process: "runtime", reason: "abnormal-exit",
    pid: 123, runtimeStartedAtMs, exitCode: code | 0, phase: "ready", stack: ["secret"],
    evidence: ["Rust panic", "secret", "Worker retained completion authority", "Worker cancellation failed (database busy)"],
    appVersion: "1.2.3", runtimeSha256: "b".repeat(64), desktopUptimeSeconds: 300, injected: "secret",
  }));
  reports.observeServices(paths, executable);
  const source = path.join(windowsDumps, "breadboard-runtime.exe.123.dmp");
  for (const invalid of [
    nativeDump(124, when, code, executable, runtimeStartedAtMs),
    nativeDump(123, when, code, path.join(root, "elsewhere", "breadboard-runtime.exe"), runtimeStartedAtMs),
    nativeDump(123, when, code, executable, runtimeStartedAtMs + 30_000),
    nativeDump(123, when, code + 1, executable, runtimeStartedAtMs),
    nativeDump(123, when - 60_000, code, executable, runtimeStartedAtMs),
  ]) {
    fs.writeFileSync(source, invalid);
    await reports.refresh();
    assert.equal(JSON.parse(read()).dump, undefined);
  }
  const correct = nativeDump(123, when, code, executable, runtimeStartedAtMs);
  fs.writeFileSync(source, correct);
  await Promise.all([reports.refresh(), reports.refresh()]);
  assert.equal(reports.recent().length, 1);
  const summary = JSON.parse(read());
  assert.equal(summary.dump, stem + ".dmp");
  assert.equal(summary.minidump.exceptionCode, "0xc0000005");
  assert.equal(summary.runtimeSha256, "b".repeat(64));
  assert.equal(summary.appVersion, "1.2.3");
  assert.equal(summary.desktopUptimeSeconds, 300);
  assert.equal(summary.exitCode, code | 0);
  assert.deepEqual(summary.evidence, ["Rust panic", "Worker retained completion authority", "Worker cancellation failed (database busy)"]);
  assert.doesNotMatch(read(), /secret|Program|injected/);
  const target = path.join(reports.directory, summary.dump);
  assert.deepEqual(fs.readFileSync(target), correct);
  fs.unlinkSync(target);
  await reports.refresh();
  assert.ok(!fs.existsSync(target));
  assert.deepEqual(fs.readFileSync(source), correct);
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

function serviceFixture(t: TestContext, bulk = false) {
  const { root, reports, read, windowsDumps } = setup(t);
  const paths = { dataRoot: path.join(root, "Data"), runtimeRoot: path.join(root, "Program"),
    bulkRoot: path.join(root, "Separate") };
  const manifest = path.join(paths.runtimeRoot, "runtime-v2", "manifests", "services.json");
  const relative = bulk ? "runtime-v2/services/cad/.venv/Scripts/python.exe" : "runtimes/python/python.exe";
  const image = path.join(bulk ? paths.bulkRoot : paths.runtimeRoot, relative);
  const service = bulk ? "cad" : "chatmock";
  const log = path.join(paths.dataRoot, "logs", "services", service + ".exits.jsonl");
  const exit = {
    classification: "target-exit", targetExitCode: 0xc00000fd, service, pid: 288, generation: 321,
    timestampMs: Date.now() - 1500, uptimeMs: 120_000, minFreeSystemCommitBytes: 1048576,
    peakCommitBytes: 12345, failureCode: "private-token", argv: "secret", stopOutcome: null,
  };
  const source = path.join(windowsDumps, "python.exe." + exit.pid + ".dmp");
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ services: [{ id: service, launchProfiles: [{
    executableAuthority: bulk ? "data-root" : "runtime-root", allowedExecutable: relative,
  }] }] }));
  fs.writeFileSync(log, JSON.stringify(exit) + "\n");
  function bytes(executable = image, started = exit.timestampMs - exit.uptimeMs) {
    return nativeDump(exit.pid, exit.timestampMs, exit.targetExitCode, executable, started);
  }
  reports.observeServices(paths);
  return { root, reports, paths, read, source, image, manifest, log, exit, bytes, windowsDumps };
}

test("a service report can attach a later Windows dump exactly once without exposing profile paths", async t => {
  const { root, reports, paths, read, source, image, log, exit, bytes, windowsDumps } = serviceFixture(t);
  fs.appendFileSync(log, JSON.stringify(exit) + "\n");
  await reports.refresh();
  assert.equal(reports.recent().length, 1);
  assert.equal(JSON.parse(read()).service, "chatmock");
  assert.equal(JSON.parse(read()).dump, undefined);
  const data = bytes(image.toUpperCase());
  fs.writeFileSync(source, data);
  await Promise.all([reports.refresh(), reports.refresh()]);
  const report = JSON.parse(read());
  assert.equal(report.process, "service");
  assert.equal(report.generation, exit.generation);
  assert.equal(report.exitCode, exit.targetExitCode);
  assert.equal(report.minidump.pid, exit.pid);
  assert.equal(report.minidump.exceptionCode, "0xc00000fd");
  assert.equal(report.minFreeSystemCommitBytes, exit.minFreeSystemCommitBytes);
  assert.equal(report.peakCommitBytes, 12345);
  assert.match(report.privacy, /private memory/);
  assert.doesNotMatch(read(), /private-token|bb-reports-|secret|Program|runtimes/);
  assert.equal(isCrashBundleFile(path.join("Breadboard", report.dump)), true);
  assert.equal(isCrashBundleFile(path.join("Breadboard", reports.recent()[0]!)), true);
  const target = path.join(reports.directory, report.dump);
  const written = fs.statSync(target).mtimeMs;
  assert.deepEqual(fs.readFileSync(target), data);
  assert.deepEqual(fs.readFileSync(source), data);
  const next = new CrashReports({ root, windowsDumps, version: "next" });
  next.observeServices(paths);
  await next.refresh();
  assert.equal(fs.statSync(target).mtimeMs, written);
  assert.equal(next.recent().length, 1);
  fs.unlinkSync(target); // Rotated under the byte limit or removed by the user.
  await next.refresh();
  assert.equal(fs.existsSync(target), false);
});

test("a real exception at the effective job limit retains both the service failure and memory attribution", async t => {
  const { reports, source, image, read, bytes, log, exit } = serviceFixture(t, true);
  fs.writeFileSync(log, JSON.stringify({ ...exit, classification: "resource-exhausted",
    guardTerminationReason: "effective-job-limit", effectiveHardLimitBytes: 56789 }) + "\n");
  fs.writeFileSync(source, bytes("\\\\?\\" + image.replaceAll("/", "\\")));
  await reports.refresh();
  const report = JSON.parse(read());
  assert.equal(report.classification, "resource-exhausted");
  assert.equal(report.guardTerminationReason, "effective-job-limit");
  assert.equal(report.effectiveHardLimitBytes, 56789);
  assert.equal(report.minidump.pid, exit.pid);
});

test("a basename, reused PID or forged exit is insufficient to collect another process's memory", async t => {
  const { reports, source, bytes, image, read, exit } = serviceFixture(t);
  const alter = (value: number, offset: number) => {
    const data = bytes();
    data.writeUInt32LE(value, offset);
    return data;
  };
  for (const data of [
    bytes("python.exe"), bytes(path.join(path.dirname(image), "other", "python.exe")),
    bytes(image, exit.timestampMs - 20_000), alter(1, 284), alter(exit.pid + 1, 288),
    alter(0xc0000409, 328), alter(Math.floor(exit.timestampMs / 1000) - 35, 20),
    alter(Math.floor(exit.timestampMs / 1000) + 10, 20), bytes().subarray(0, 445),
  ]) {
    fs.writeFileSync(source, data);
    await reports.refresh();
    assert.equal(JSON.parse(read()).dump, undefined);
  }
  fs.writeFileSync(source, bytes());
  fs.linkSync(source, source + ".link");
  await reports.refresh();
  assert.equal(reports.recent().length, 1);
  assert.deepEqual(fs.readdirSync(reports.directory), reports.recent());
});

test("normal exits, guard kills, malformed records and linked service logs are ignored", async t => {
  const { reports, source, manifest, log, bytes, exit } = serviceFixture(t);
  fs.writeFileSync(source, bytes());
  fs.writeFileSync(log, "{\n" + [
    { service: "../chatmock" }, { generation: -3 }, { pid: "288" }, { uptimeMs: -1 },
    { classification: "stopped" }, { stopOutcome: "graceful" }, { guardTerminationReason: "secret" },
    { targetExitCode: 0xc000013a }, { targetExitCode: 1 }, { targetExitCode: 0xffffffff },
    { classification: "resource-exhausted", targetExitCode: 1 }, { timestampMs: 1 },
    { timestampMs: exit.timestampMs + 86400000 },
  ].map(extra => JSON.stringify({ ...exit, ...extra })).join("\n") + "\n");
  await reports.refresh();
  assert.deepEqual(reports.recent(), []);
  fs.writeFileSync(log, JSON.stringify(exit) + "\n");
  fs.linkSync(log, log + ".link");
  await reports.refresh();
  assert.deepEqual(reports.recent(), []);
  fs.unlinkSync(log + ".link");
  fs.writeFileSync(manifest, JSON.stringify({ services: [{ id: "chatmock", launchProfiles: [{
    executableAuthority: "runtime-root", allowedExecutable: "../runtimes/python/python.exe",
  }] }] }));
  await reports.refresh();
  assert.deepEqual(reports.recent(), []);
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
