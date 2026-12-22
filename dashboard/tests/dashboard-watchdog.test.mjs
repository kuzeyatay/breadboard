import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendDiagnostic } from "../scripts/runtime-v2-dashboard-diagnostics.mjs";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-"));
fs.mkdirSync(path.join(data, "logs"));
test.after(() => fs.rmSync(data, { recursive: true, force: true }));
const manifestPath = path.join(data, "routes-manifest.json");
fs.writeFileSync(manifestPath, JSON.stringify({ staticRoutes: [{ page: "/api/earlier" }],
  dynamicRoutes: [{ page: "/api/culprit/[id]", regex: "^/api/culprit/([^/]+)$" }] }));

const watchdogUrl = new URL("../scripts/runtime-v2-dashboard-watchdog.mjs", import.meta.url).href;

function recoveryFixture(source) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { armDashboardRecovery } from ${JSON.stringify(watchdogUrl)};
    ${source}
  `], {
    encoding: "utf8", windowsHide: true, timeout: 10_000,
    env: { ...process.env, BREADBOARD_DATA_DIR: data, NODE_OPTIONS: "" },
  });
  assert.ifError(child.error);
  return child;
}

test("the recovery timer disarms when its dashboard channel closes", () => {
  const child = recoveryFixture(`
    const timer = armDashboardRecovery(60_000);
    if (!timer?.pid) throw new Error("No recovery timer");
    timer.ref();
    timer.once("exit", code => { process.exitCode = code === 0 ? 0 : 1; });
    timer.disconnect();
  `);
  assert.equal(child.status, 0, child.stderr);
});

test("the recovery timer still stops its own stalled dashboard", () => {
  const child = recoveryFixture(`
    const timer = armDashboardRecovery(150);
    if (!timer?.pid) process.exit(0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);
    process.exit(0);
  `);
  assert.equal(child.stderr, "");
  assert.ok(child.status !== 0 || child.signal);
});

test("a missing recovery executable cannot throw an unhandled child error", () => {
  const child = recoveryFixture(`
    process.execPath = ${JSON.stringify(path.join(data, "unavailable-node.exe"))};
    armDashboardRecovery(60_000);
    await new Promise(resolve => setTimeout(resolve, 300));
  `);
  assert.equal(child.status, 0, child.stderr);
  assert.match(fs.readFileSync(path.join(data, "logs", "dashboard-watchdog.log"), "utf8"), /Recovery timer unavailable/);
});

test("managed stop drains active responses while retiring idle and incomplete connections", { timeout: 12_000 }, async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/dashboard-managed-http.mjs", import.meta.url))], {
    windowsHide: true, stdio: ["pipe", "ignore", "inherit", "ipc"],
    env: { ...process.env, BREADBOARD_RUNTIME_V2_ACTIVE: "true", BREADBOARD_DATA_DIR: data },
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exited = once(child, "exit");
  const [port] = await once(child, "message");
  const url = "http://127.0.0.1:" + port;
  const idle = net.connect(port, "127.0.0.1");
  const partial = net.connect(port, "127.0.0.1");
  t.after(() => { idle.destroy(); partial.destroy(); });
  await Promise.all([once(idle, "connect"), once(partial, "connect")]);
  partial.write("GET /incomplete HTTP/1.1\r\nHost:");
  child.stdin.write('{"type":"stop",');
  const res = await fetch(url + "/active", { signal: t.signal });
  const reader = res.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "first");
  const closing = once(child, "message");
  child.stdin.end('"force":false}\n');
  assert.deepEqual((await closing).slice(0, 1), ["closing"]);
  child.send("finish");
  assert.equal(Buffer.from((await reader.read()).value).toString(), "last");
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(await exited, [143, null]);
});

function fixture(behavior, env = {}, watchdogOptions = "", beforeReady = "") {
  const source = `
    import http from 'node:http';
    import { startDashboardWatchdog } from ${JSON.stringify(watchdogUrl)};
    const Database = ${sqliteRequire};
    const server = http.createServer((req, res) => { res.statusCode = 503; res.end('dependency unavailable'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    startDashboardWatchdog({port, intervalMs: 50, timeoutMs: 100, failureLimit: 4, manifestPath: ${JSON.stringify(manifestPath)}, ${watchdogOptions}});
    // No startup kill before the first response, even after several probes.
    await new Promise(resolve => setTimeout(resolve, 600));
    ${beforeReady}
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    await new Promise(resolve => setTimeout(resolve, 300));
    ${behavior}
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BREADBOARD_DATA_DIR: data, ...env } });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Watchdog fixture timed out: ${output}`)); }, 15_000);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, output }); });
  });
}

test("dashboard watchdog tolerates cold startup, HTTP errors and a transient outage", async () => {
  const result = await fixture(`
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => setTimeout(resolve, 70));
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    await new Promise(resolve => setTimeout(resolve, 600));
    console.log('responsive'); process.exit(0);
  `);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /responsive/);
});

test("dashboard watchdog ends a service whose main event loop stops accepting requests", async () => {
  const result = await fixture(`
    console.log('stalling');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    console.log('missed-stall'); process.exit(0);
  `);
  assert.match(result.output, /stalling/);
  assert.doesNotMatch(result.output, /missed-stall/);
  assert.ok(result.code !== 0 || result.signal, result.output);
});

test("dashboard watchdog ends a service stuck in native code, where no stack can be taken", async () => {
  // A synchronous database query looks like this: the thread never returns to JavaScript, so the inspector gets no answer.
  const result = await fixture(`
    await fetch('http://127.0.0.1:' + port + '/api/earlier');
    // The handler of this request is where the server gets stuck.
    server.prependListener('request', request => { if (request.url.startsWith('/api/culprit')) { console.log('stalling'); spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']); } });
    const { spawnSync } = await import('node:child_process');
    await fetch('http://127.0.0.1:' + port + '/api/culprit/private-id?view=private-search');
    console.log('missed-stall'); process.exit(0);
  `, { BREADBOARD_DATA_DIR: data });
  assert.match(result.output, /stalling/);
  assert.doesNotMatch(result.output, /missed-stall/);
  assert.ok(result.code !== 0 || result.signal, result.output);
  const log = fs.readFileSync(path.join(data, 'logs', 'dashboard-watchdog.log'), 'utf8');
  assert.match(log, /GET \/api\/earlier\n.*GET \/api\/culprit\/\[id\]\n/, log);
  assert.doesNotMatch(log, /api\/health/, 'the probe does not list itself');
  const diagnostics = fs.readFileSync(path.join(data, "logs", "dashboard-diagnostics.jsonl"), "utf8");
  assert.doesNotMatch(log + diagnostics, /private-id|private-search/);
  const samples = diagnostics.trim().split("\n").map(line => JSON.parse(line));
  const exit = samples.filter(row => row.event === "watchdog-restart").at(-1);
  assert.ok(exit.mainMemory.heapUsed > 0 && exit.mainMemory.heapLimit > exit.mainMemory.heapUsed);
  assert.ok(exit.rssBytes > 0 && exit.failedProbes === 4 && exit.sampleAgeMs > 0);
  assert.equal(exit.recentRequests.at(-1).route, "/api/culprit/[id]");
  assert.equal(exit.recentRequests.at(-1).outcome, "in-flight");
  assert.equal(exit.recentRequests.at(-2).status, 503);
  assert.ok(samples.some(row => row.pid === exit.pid && row.event === "ready"));
});

const sqliteRequire = `(await import("node:module")).createRequire(${JSON.stringify(fileURLToPath(new URL("../package.json", import.meta.url)))})("better-sqlite3")`;

test("dashboard watchdog names the SQLite statement a stuck main thread is running", async () => {
  const result = await fixture(`
    console.log('stalling');
    db.prepare("with recursive stuckquery(x) as (select 1 union all select x + 1 from stuckquery where x < 5000000000) select count(*) from stuckquery").get();
    console.log('missed-stall'); process.exit(0);
  `, {}, `sqlite: Database, slowSqliteMs: 50`, `
    // Record a completed slow call before the first successful health probe arms the watchdog.
    const db = new Database(":memory:");
    db.prepare("select count(*) from (with recursive slowfinished(x) as (select 1 union all select x + 1 from slowfinished where x < 3000000) select x from slowfinished)").get();
  `).catch(error => ({ error }));
  assert.ok(!result.error, result.error?.message);
  assert.match(result.output, /stalling/);
  assert.doesNotMatch(result.output, /missed-stall/);
  const log = fs.readFileSync(path.join(data, "logs", "dashboard-watchdog.log"), "utf8");
  assert.match(log, /main thread inside SQLite for \d+\.\d s: with recursive stuckquery/, log);
  const slow = fs.readFileSync(path.join(data, "logs", "dashboard-slow-sqlite.log"), "utf8");
  assert.match(slow, /\d+ ms: select count\(\*\) from \(with recursive slowfinished[^\n]*\n\s+at /, slow);
  const exit = fs.readFileSync(path.join(data, "logs", "dashboard-diagnostics.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(row => row.event === "watchdog-restart").at(-1);
  assert.match(exit.sqlite.sql, /stuckquery/);
  assert.ok(exit.freeSystemMemoryBytes > 0);
});

test("the exception observer preserves the fatal exit and its stack", async () => {
  const result = await fixture(`setImmediate(() => { const error = new Error("fixture"); error.code = "ERR_FIXTURE"; throw error; });`);
  assert.equal(result.code, 1, result.output);
  const line = result.output.split("\n").find(line => line.startsWith("[dashboard-exception] "));
  const crash = JSON.parse(line.slice("[dashboard-exception] ".length));
  assert.equal(crash.code, "ERR_FIXTURE");
  assert.ok(crash.frames.length && crash.memory.heapUsed);
});

test("diagnostic rotation retains the previous complete segment", () => {
  const file = path.join(data, "logs", "rotation.jsonl");
  for (const line of ["aaa\n", "bbb\n", "ccc\n", "ddd\n", "eee\n"]) appendDiagnostic(file, line, 8);
  assert.equal(fs.readFileSync(file, "utf8"), "eee\n");
  assert.equal(fs.readFileSync(file + ".1", "utf8"), "ccc\nddd\n");
});
