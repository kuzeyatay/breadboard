import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readDashboardCrashHistory } from "../src/main/crash-history";
import { writeDiagnosticBundle } from "../src/main/diagnostic-bundle";
import { runtimeProductCopy } from "../src/shared/runtime-product-copy";

test("crash history correlates samples by process lifetime and reads legacy reconnects", t => {
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), "bb-crash-history-"));
  t.after(() => fs.rmSync(logs, { recursive: true, force: true }));
  fs.mkdirSync(path.join(logs, "services"));
  const before = readDashboardCrashHistory(logs);
  assert.deepEqual(before.recentExits, []);
  assert.equal(before.latestWatchdogSample, null);
  const write = (name: string, lines: unknown[]) => fs.writeFileSync(path.join(logs, name),
    lines.map(line => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + "\n");
  write("dashboard-diagnostics.jsonl.1", [{ at: new Date(900).toISOString(), pid: 4 },
    { at: new Date(1100).toISOString(), pid: 4, rssBytes: 150 }]);
  write("dashboard-diagnostics.jsonl", [{ at: new Date(1550).toISOString(), pid: 4 }, "{partial"]);
  write("services/dashboard.exits.jsonl", [
    { generation: 8, timestampMs: 1400, uptimeMs: 400, pid: 4 },
    { generation: 9, timestampMs: 1500, uptimeMs: 50, pid: 4 },
  ]);
  write("services/dashboard.log", ["[service=dashboard generation=7 stream=stderr] FATAL ERROR: Zone Allocation failed - process out of memory",
    "[service=dashboard generation=8 stream=stderr] ⨯ uncaughtException: TypeError: Invalid state: Controller is already closed"]);
  write("desktop.log", ["2026-11-16T11:45:44.899Z [tabs] page lost in a tab; showing the reconnect scene and waiting for http://localhost/gardens/private?chat=secret"]);
  const report = readDashboardCrashHistory(logs);
  assert.equal(report.recentExits[0]?.lastWatchdogSample, null);
  assert.equal(report.recentExits[1]?.lastWatchdogSample?.rssBytes, 150);
  assert.equal(report.observedErrors[0]?.closedStreamExceptions, 1);
  assert.equal(report.observedErrors[1]?.v8FatalOom, true);
  assert.deepEqual(report.recentWorkspaceEvents[0], { at: "2026-11-16T11:45:44.899Z", event: "workspace tab disconnected" });
  assert.doesNotMatch(JSON.stringify(report), /private|secret/);
});

test("damaged diagnostic records leave earlier process history readable on the recovery screen", t => {
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), "bb-damaged-history-"));
  t.after(() => fs.rmSync(logs, { recursive: true, force: true }));
  fs.mkdirSync(path.join(logs, "services"));
  const collected = new Date(5000).toISOString();
  const deep = "[".repeat(8000) + "0" + "]".repeat(8000);
  fs.writeFileSync(path.join(logs, "dashboard-diagnostics.jsonl"), [
    JSON.stringify({ at: collected, pid: 7, rssBytes: 123, recentRequests: [{ method: "GET" }] }),
    JSON.stringify({ at: { toString: null, valueOf: null }, pid: 7 }),
    `{"at":"${collected}","pid":7,"exception":${deep}}`,
  ].join("\n"));
  fs.writeFileSync(path.join(logs, "services", "dashboard.exits.jsonl"), [
    JSON.stringify({ pid: 7, timestampMs: "6000", uptimeMs: "2000", generation: 1 }),
    JSON.stringify({ pid: 7, timestampMs: { toString: null, valueOf: null }, generation: 2 }),
    `{"pid":7,"generation":3,"context":${deep}}`,
  ].join("\n"));
  const report = readDashboardCrashHistory(logs);
  assert.equal(report.latestWatchdogSample?.rssBytes, 123);
  assert.equal(report.recentExits.find(exit => (exit as Record<string, unknown>).generation === 1)?.lastWatchdogSample?.rssBytes, 123);
  assert.doesNotThrow(() => JSON.stringify(runtimeProductCopy(report), null, 2));
});

test("the diagnostic zip includes the dashboard report and its supporting files", { skip: process.platform !== "win32" }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-crash-bundle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logsDir = path.join(dir, "logs");
  fs.mkdirSync(path.join(logsDir, "services"), { recursive: true });
  const exit = { service: "dashboard", generation: 12, classification: "resource-exhausted" };
  fs.writeFileSync(path.join(logsDir, "services", "dashboard.exits.jsonl"), JSON.stringify(exit) + "\n");
  const bundle = await writeDiagnosticBundle({
    destination: path.join(dir, "diagnostics.zip"), logsDir, crashDumpsDir: path.join(dir, "dumps"),
    report: { dashboardCrashHistory: readDashboardCrashHistory(logsDir) },
  });
  const tar = path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe");
  const read = (file: string) => JSON.parse(execFileSync(tar, ["-xOf", bundle.path, file], { encoding: "utf8" }));
  assert.equal(read("./diagnostics.json").dashboardCrashHistory.recentExits[0].classification, "resource-exhausted");
  assert.deepEqual(read("./logs/services/dashboard.exits.jsonl"), exit);
});

test("an unavailable optional log directory does not prevent exporting the remaining evidence", { skip: process.platform !== "win32" }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-partial-bundle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logsDir = path.join(dir, "logs");
  const crashDumpsDir = path.join(dir, "dumps");
  fs.writeFileSync(logsDir, "directory unavailable");
  fs.mkdirSync(crashDumpsDir);
  fs.writeFileSync(path.join(crashDumpsDir, "recent.dmp"), "private test dump");
  fs.writeFileSync(path.join(crashDumpsDir, "settings.dat"), "Crashpad database configuration");
  fs.writeFileSync(path.join(crashDumpsDir, "metadata"), "local identifiers");
  fs.mkdirSync(path.join(crashDumpsDir, "attachments"));
  fs.writeFileSync(path.join(crashDumpsDir, "attachments", "unrelated.dmp"), "private attachment");
  fs.mkdirSync(path.join(crashDumpsDir, "Breadboard"));
  fs.writeFileSync(path.join(crashDumpsDir, "Breadboard", "report.dmp.tmp"), "incomplete");
  const bundle = await writeDiagnosticBundle({ destination: path.join(dir, "report.zip"), logsDir, crashDumpsDir, report: { recovered: true } });
  assert.equal(bundle.files, 2);
  const tar = path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe");
  const read = (file: string) => execFileSync(tar, ["-xOf", bundle.path, file], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(read("./diagnostics.json")), { recovered: true });
  assert.equal(read("./crash-dumps/recent.dmp"), "private test dump");
});

test("a diagnostic ZIP preserves service dump bytes and excludes linked files and empty dumps", {
  skip: process.platform !== "win32",
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-service-bundle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logsDir = path.join(dir, "logs");
  const crashDumpsDir = path.join(dir, "dumps");
  const reports = path.join(crashDumpsDir, "Breadboard");
  fs.mkdirSync(reports, { recursive: true });
  fs.mkdirSync(logsDir);
  const stem = Date.now() + "-service-" + "a".repeat(36);
  const bytes = Buffer.alloc(126_008, 0x7e);
  bytes.write("MDMP");
  fs.writeFileSync(path.join(reports, stem + ".dmp"), bytes);
  fs.writeFileSync(path.join(reports, stem + ".json"), JSON.stringify({ dump: stem + ".dmp" }));
  const unrelated = path.join(dir, "private-file");
  fs.writeFileSync(unrelated, "private content");
  fs.linkSync(unrelated, path.join(logsDir, "different.log"));
  fs.linkSync(unrelated, path.join(crashDumpsDir, "unrelated.dmp"));
  fs.writeFileSync(path.join(crashDumpsDir, "empty.dmp"), "");
  const bundle = await writeDiagnosticBundle({
    destination: path.join(dir, "report.zip"), logsDir, crashDumpsDir, report: {},
  });
  assert.equal(bundle.files, 3);
  const tar = path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe");
  const read = (suffix: string) => execFileSync(tar, ["-xOf", bundle.path, "./crash-dumps/Breadboard/" + stem + suffix]);
  assert.deepEqual(read(".dmp"), bytes);
  assert.equal(JSON.parse(read(".json").toString("utf8")).dump, stem + ".dmp");
});
