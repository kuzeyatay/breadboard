import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { writeDiagnosticBundle } from "../src/main/diagnostic-bundle";
import { installVSCode } from "../src/main/vscode-installation";
import { createWindowsInput } from "../src/main/windows-click";

test("a broken diagnostic pipe does not replay a Windows input action", { skip: process.platform !== "win32" }, async t => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stderr: new PassThrough() });
  t.mock.method(fs, "existsSync", () => true);
  const launch = t.mock.method(childProcess, "spawn", () => child);
  const sent = createWindowsInput("").click(0, 0);
  try { assert.doesNotThrow(() => child.stderr.emit("error", new Error("pipe closed"))); }
  finally { child.emit("close", 0); await sent; }
  assert.equal(launch.mock.callCount(), 1);
});

test("diagnostics wait for the archiver to close and report its exit after stderr is lost", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diagnostics-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destination = path.join(dir, "test.zip");
  fs.writeFileSync(destination, "previous complete report");
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  let started!: () => void;
  const launched = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(childProcess, "spawn", (_command: string, args: string[]) => {
    fs.writeFileSync(args[args.indexOf("-f") + 1]!, "incomplete archive");
    started();
    return child;
  });
  const done = writeDiagnosticBundle({
    destination, report: {}, logsDir: dir, crashDumpsDir: dir,
  });
  let reported = false;
  const result = assert.rejects(done, /tar exited with 2/).then(() => { reported = true; });
  await Promise.race([launched, done]);
  try {
    assert.doesNotThrow(() => child.stderr.emit("error", new Error("pipe closed")));
    child.emit("exit", 2);
    await setImmediate();
    assert.equal(reported, false);
  } finally { child.emit("close", 2); await result; }
  assert.equal(fs.readFileSync(destination, "utf8"), "previous complete report");
  assert.deepEqual(fs.readdirSync(dir), ["test.zip"]);
});

test("a stopped VS Code extraction keeps its private staging directory until the unpacker exits", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "code-extraction-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  let started!: () => void;
  const launched = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(childProcess, "spawn", () => { started(); return child; });
  const archive = "test archive";
  const release = {
    url: "https://vscode.download.prss.microsoft.com/test.zip", version: "0".repeat(40),
    sha256hash: createHash("sha256").update(archive).digest("hex"),
  };
  const fetcher: typeof fetch = async url => String(url) === release.url ? new Response(archive) : Response.json(release);
  const install = installVSCode({ stateRoot: root, payloadRoot: root }, () => {}, fetcher);
  const result = assert.rejects(install, /cancelled/);
  await Promise.race([launched, install]);
  const versions = path.join(root, "versions");
  try {
    assert.doesNotThrow(() => child.stderr.emit("error", new Error("pipe closed")));
    child.emit("error", new Error("cancelled"));
    await setImmediate();
    assert.ok(fs.readdirSync(versions).some(name => name.startsWith(".download-")));
  } finally { child.emit("close", null); await result; }
  assert.deepEqual(fs.readdirSync(versions), []);
});
