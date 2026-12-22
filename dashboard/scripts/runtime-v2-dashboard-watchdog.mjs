import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import inspector from "node:inspector";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { appendDiagnostic, dashboardLogPath, dashboardResourceCounters, memorySample, observeDashboardErrors, routeClassifier } from "./runtime-v2-dashboard-diagnostics.mjs";

/** A live PID is not proof that the workspace can still accept requests.
 * Run the probe off the server's event loop so a stalled synchronous task
 * cannot also stall recovery. Runtime V2 remains the sole restart owner. */
export function startDashboardWatchdog({ port, intervalMs = 10_000, timeoutMs = 5_000, failureLimit = 6,
  manifestPath = path.resolve(".next-desktop", "routes-manifest.json"), sqlite = bundledSqlite(), slowSqliteMs = 2_000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid dashboard watchdog port");
  const requests = new SharedArrayBuffer(SLOTS * (12 + SLOT_BYTES));
  const statement = new SharedArrayBuffer(16 + SQL_BYTES);
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { port, intervalMs, timeoutMs, failureLimit, requests, statement, manifestPath, initialMemory: memorySample() },
    execArgv: [],
  });
  const observeListener = process.env.BREADBOARD_RUNTIME_V2_ACTIVE === "true" && !process.stdin.isTTY
    ? watchDashboardStop(worker, port) : undefined;
  const counters = process.env.BREADBOARD_RESOURCE_TRACE === "1" ? dashboardResourceCounters() : null;
  const stopTracing = traceRequests(requests, observeListener, counters);
  if (sqlite) {
    try { traceSqlite(statement, sqlite, slowSqliteMs); }
    catch (error) { console.error("[dashboard-watchdog] SQLite tracing unavailable:", error?.message ?? error); }
  }
  const errors = observeDashboardErrors(detail => worker.postMessage({ exception: detail }));
  let previousLoop = performance.eventLoopUtilization();
  const sampler = setInterval(() => {
    const loop = performance.eventLoopUtilization();
    worker.postMessage({ memory: memorySample(), resources: counters?.sample(), exceptions: errors.count(),
      eventLoopUtilization: performance.eventLoopUtilization(loop, previousLoop).utilization });
    previousLoop = loop;
  }, 10_000);
  sampler.unref();
  worker.once("exit", () => {
    clearInterval(sampler);
    errors.close();
    stopTracing();
  });
  worker.on("error", error => console.error("[dashboard-watchdog] Probe unavailable:", error.message));
  worker.unref();
  return worker;
}

// Runtime V2 sends a single JSON record over its private pipe. Next installs
// signal handlers once its server is listening, including on Windows.
function watchDashboardStop(worker, port) {
  const input = process.stdin;
  const activeResponses = new Map();
  let stopping = false;
  let record = "";
  const detach = () => {
    input.off("data", onData);
    input.off("error", detach);
    input.pause();
  };
  const onData = chunk => {
    if (record.length + chunk.length > 1024) return detach();
    record += chunk;
    if (!record.includes("\n")) return;
    detach();
    let command;
    try { command = JSON.parse(record); } catch { return; }
    if (!command || command.type !== "stop" || command.force !== false || Object.keys(command).length !== 2) return;
    // Once drain begins, failed health probes no longer indicate a stall.
    stopping = true;
    void worker.terminate().catch(() => {});
    if (!process.emit("SIGTERM", "SIGTERM")) process.exit(0);
    // Node's server.close() can wait indefinitely for a browser preconnect
    // or partial request header. Only responses already in progress need time.
    for (const [socket, count] of activeResponses) {
      if (count === 0) socket.destroy();
    }
  };
  input.setEncoding("utf8");
  input.once("error", detach);
  input.on("data", onData);
  input.unref?.();
  return server => {
    if (server.address()?.port !== port) return;
    server.on("connection", socket => {
      if (stopping) { socket.destroy(); return; }
      activeResponses.set(socket, 0);
      socket.once("close", () => activeResponses.delete(socket));
    });
    server.prependListener("request", (request, response) => {
      const socket = request.socket;
      if (!activeResponses.has(socket)) return;
      activeResponses.set(socket, activeResponses.get(socket) + 1);
      response.once("close", () => {
        if (!activeResponses.has(socket)) return;
        const remaining = activeResponses.get(socket) - 1;
        activeResponses.set(socket, remaining);
        if (stopping && !remaining) socket.end();
      });
    });
  };
}

// Every stall on record (2026-11-14..17) had no request in flight and a main
// thread that never answered the inspector: native code, most likely a long
// synchronous better-sqlite3 call from a background job. Each statement notes
// its SQL in shared memory before it runs, so the watchdog can name it while
// the thread is still stuck; one that finishes slowly is logged with its stack.
const SQL_BYTES = 1024;
// The launcher runs this from the standalone server's folder. The bundle
// requires better-sqlite3 through Turbopack's hashed alias in
// .next-desktop/node_modules; require caches by real path, so loading it the
// same way patches the module instance the server queries with.
function bundledSqlite() {
  try {
    const aliases = path.resolve(".next-desktop", "node_modules");
    const alias = fs.readdirSync(aliases).find(name => name.startsWith("better-sqlite3"));
    return alias ? createRequire(path.resolve("server.js"))(path.join(aliases, alias)) : null;
  } catch {
    return null;
  }
}
export function traceSqlite(shared, Database, slowMs) {
  const header = new Int32Array(shared, 0, 2); // [seqlock revision, text length]
  const startedAt = new Float64Array(shared, 8, 1);
  const bytes = new Uint8Array(shared, 16, SQL_BYTES);
  const encoder = new TextEncoder();
  let depth = 0;
  const run = (sql, call) => {
    if (depth++) { try { return call(); } finally { depth--; } }
    const at = Date.now();
    Atomics.add(header, 0, 1);
    startedAt[0] = at;
    Atomics.store(header, 1, encoder.encodeInto(String(sql).slice(0, SQL_BYTES), bytes).written);
    Atomics.add(header, 0, 1);
    try { return call(); } finally {
      depth--;
      Atomics.store(header, 1, 0);
      const ms = Date.now() - at;
      if (ms >= slowMs) {
        const stack = new Error().stack.split("\n").slice(3, 15).join("\n");
        appendDiagnostic(dashboardLogPath("dashboard-slow-sqlite.log"),
          `${new Date().toISOString()} pid=${process.pid} ${ms} ms: ${String(sql).replace(/\s+/g, " ").slice(0, 600)}\n${stack}\n`);
      }
    }
  };
  const probe = new Database(":memory:");
  const Statement = Object.getPrototypeOf(probe.prepare("select 1"));
  probe.close();
  for (const name of ["run", "get", "all"]) {
    const original = Statement[name];
    Statement[name] = function (...args) { return run(this.source, () => original.apply(this, args)); };
  }
  const iterate = Statement.iterate;
  Statement.iterate = function (...args) {
    const sql = this.source, iterator = run(sql, () => iterate.apply(this, args));
    return { next: value => run(sql, () => iterator.next(value)), return: value => iterator.return(value),
      throw: error => iterator.throw(error), [Symbol.iterator]() { return this; } };
  };
  for (const name of ["exec", "pragma"]) {
    const original = Database.prototype[name];
    Database.prototype[name] = function (sql, ...args) { return run(name === "pragma" ? `PRAGMA ${sql}` : sql, () => original.call(this, sql, ...args)); };
  }
}

function runningStatement(shared) {
  const header = new Int32Array(shared, 0, 2), startedAt = new Float64Array(shared, 8, 1), bytes = new Uint8Array(shared, 16, SQL_BYTES);
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = Atomics.load(header, 0);
    if (before % 2) continue;
    const length = Atomics.load(header, 1), at = startedAt[0];
    const sql = new TextDecoder().decode(bytes.slice(0, length));
    if (before !== Atomics.load(header, 0)) continue;
    return length ? { runningMs: Date.now() - at, sql: sql.replace(/\s+/g, " ") } : null;
  }
  return null;
}

// A thread stuck in native code (a long synchronous query) cannot be asked what
// it is doing, so the server notes each request as it arrives in memory this
// thread can read on its own. Arrival order gives context for concurrent work.
const SLOTS = 24, SLOT_BYTES = 192;
function traceRequests(shared, observeListener, counters) {
  const revisions = new Int32Array(shared, 0, SLOTS);
  const status = new Int32Array(shared, SLOTS * 4, SLOTS);
  const duration = new Int32Array(shared, SLOTS * 8, SLOTS);
  const bytes = new Uint8Array(shared, SLOTS * 12);
  let sequence = 0;
  const encoder = new TextEncoder();
  const emit = http.Server.prototype.emit;
  const tracedEmit = function (event, request, response) {
    if (event === "listening") observeListener?.(this);
    if (event === "request") {
      try {
        const pathname = String(request.url).slice(0, 180).split(/[?#]/, 1)[0];
        if (pathname !== "/api/health") {
          const slot = sequence++ % SLOTS, start = slot * SLOT_BYTES;
          const at = Date.now();
          Atomics.add(revisions, slot, 1);
          Atomics.store(status, slot, 0);
          Atomics.store(duration, slot, 0);
          bytes.fill(0, start, start + SLOT_BYTES);
          encoder.encodeInto(`${at} ${request.method} ${pathname}`, bytes.subarray(start, start + SLOT_BYTES - 1));
          const revision = Atomics.add(revisions, slot, 1) + 1;
          counters?.start(request.method, pathname);
          response.once("close", () => {
            counters?.finish(response.writableFinished);
            if (Atomics.load(revisions, slot) !== revision) return;
            Atomics.add(revisions, slot, 1);
            Atomics.store(duration, slot, Math.min(2_147_483_647, Math.max(0, Date.now() - at)));
            Atomics.store(status, slot, response.writableFinished ? response.statusCode : -1);
            Atomics.add(revisions, slot, 1);
          });
        }
      } catch { /* tracing never gets in the way of serving */ }
    }
    return emit.apply(this, arguments);
  };
  http.Server.prototype.emit = tracedEmit;
  return () => { if (http.Server.prototype.emit === tracedEmit) http.Server.prototype.emit = emit; };
}
function recentRequests(shared, classify) {
  const revisions = new Int32Array(shared, 0, SLOTS);
  const status = new Int32Array(shared, SLOTS * 4, SLOTS);
  const duration = new Int32Array(shared, SLOTS * 8, SLOTS);
  const bytes = new Uint8Array(shared, SLOTS * 12), decoder = new TextDecoder();
  const rows = [];
  for (let slot = 0; slot < SLOTS; slot++) {
    const before = Atomics.load(revisions, slot);
    if (!before || before % 2) continue;
    const raw = bytes.slice(slot * SLOT_BYTES, (slot + 1) * SLOT_BYTES);
    const code = Atomics.load(status, slot), durationMs = Atomics.load(duration, slot);
    if (before !== Atomics.load(revisions, slot)) continue;
    const text = decoder.decode(raw.subarray(0, raw.indexOf(0) < 0 ? raw.length : raw.indexOf(0)));
    const [stamp, method, pathname] = text.split(" ");
    if (Number(stamp) && pathname) rows.push({ at: Number(stamp), method, route: classify(pathname),
      outcome: code > 0 ? "finished" : code < 0 ? "aborted" : "in-flight",
      status: code > 0 ? code : null, durationMs: code ? durationMs : null });
  }
  rows.sort((a, b) => a.at - b.at);
  return rows;
}

function responds(port, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    let request;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      request = http.get({ host: "127.0.0.1", port, path: "/api/health", agent: false }, response => {
        response.resume();
        // An HTTP error still proves the event loop is serving. Do not restart
        // a responsive workspace because another dependency is unhealthy.
        finish(true);
      });
      request.on("error", () => finish(false));
    } catch {
      // A synchronous socket allocation error must not end the probe loop.
      finish(false);
    }
  });
}

const mb = bytes => `${Math.round(bytes / 1048576)} MB`;

// Own append-only file, not stderr: worker stdio is relayed by the stuck main
// thread, a full stderr pipe blocks writeSync, and services/dashboard.log is
// atomically rewritten by the runtime.
function record(text) {
  const line = `${new Date().toISOString()} pid=${process.pid} ${text}\n`;
  appendDiagnostic(dashboardLogPath("dashboard-watchdog.log"), line);
}

// Inspector shutdown can block the probe thread itself. Keep the backup
// timer in a separate process, tied to this dashboard's private IPC channel.
// If the dashboard exits first, retire the timer before its PID can be reused.
export function armDashboardRecovery(timeoutMs) {
  const unavailable = () => record("Recovery timer unavailable. The probe will stop the stalled process directly.");
  try {
    const timer = spawn(process.execPath, ["-e", `
      const owner = Number(process.argv[1]);
      if (!process.connected || process.ppid !== owner) process.exit(0);
      const timer = setTimeout(() => {
        if (process.connected && process.ppid === owner) {
          try { process.kill(owner, "SIGKILL"); } catch {}
        }
        process.exit(0);
      }, Number(process.argv[2]));
      process.once("disconnect", () => clearTimeout(timer));
    `, String(process.pid), String(timeoutMs)], {
      windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { SystemRoot: process.env.SystemRoot, ELECTRON_RUN_AS_NODE: "1" },
    });
    timer.on("error", unavailable);
    timer.channel?.unref();
    timer.unref();
    return timer;
  } catch {
    unavailable();
  }
}

/** What the stalled main thread is doing. Inspector messages reach a busy
 * JS loop through a V8 interrupt; a thread stuck in native code or GC never
 * answers, which is itself the diagnosis. */
export function mainThreadSnapshot(timeoutMs = 5_000) {
  return new Promise(resolve => {
    let session;
    let finished = false;
    const finish = text => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { session?.disconnect(); } catch { /* already gone */ }
      resolve(text);
    };
    const timer = setTimeout(() => finish(`main thread did not pause within ${timeoutMs} ms (blocked in native code, sync I/O, or GC)`), timeoutMs);
    try {
      session = new inspector.Session();
      session.connectToMainThread();
      const scripts = new Map();
      session.on("Debugger.scriptParsed", ({ params }) => scripts.set(params.scriptId, params.url));
      session.on("Debugger.paused", ({ params }) => {
        if (finished) return;
        session.post("Runtime.getHeapUsage", (_error, heap) => {
          const frames = params.callFrames.slice(0, 25).map(frame =>
            `    at ${frame.functionName || "<anonymous>"} (${frame.url || scripts.get(frame.location.scriptId) || "?"}:${frame.location.lineNumber + 1}:${frame.location.columnNumber + 1})`);
          finish(`${heap ? `main heap used=${mb(heap.usedSize)} total=${mb(heap.totalSize)}\n` : ""}main thread stack:\n${frames.join("\n")}`);
        });
      });
      session.post("Debugger.enable", error => {
        // Disconnecting at the deadline also completes outstanding callbacks.
        if (finished) return;
        if (error) finish(`main thread stack unavailable: ${error.message}`);
        else session.post("Debugger.pause", pauseError => {
          if (pauseError) finish(`main thread stack unavailable: ${pauseError.message}`);
        });
      });
    } catch (error) {
      finish(`main thread stack unavailable: ${error?.message ?? error}`);
    }
  });
}

if (!isMainThread && workerData?.port) {
  const { port, intervalMs, timeoutMs, failureLimit, requests, statement, manifestPath } = workerData;
  const classify = routeClassifier(manifestPath);
  let memory = workerData.initialMemory;
  let resources;
  let exceptions = 0;
  let eventLoopUtilization = null;
  let ready = false;
  let failures = 0;
  let stallStart = null;
  let lastSampleAt = 0;
  function snapshot(event, exception) {
    const at = Date.now();
    const rows = recentRequests(requests, classify);
    appendDiagnostic(dashboardLogPath("dashboard-diagnostics.jsonl"), JSON.stringify({
      at: new Date(at).toISOString(), pid: process.pid, event, ready, failedProbes: failures,
      uptimeSeconds: Math.round(process.uptime()), rssBytes: process.memoryUsage.rss(),
      mainMemory: memory, resources, sampleAgeMs: at - memory.at, exceptions, exception, eventLoopUtilization, recentRequests: rows,
      sqlite: statement ? runningStatement(statement) : null, freeSystemMemoryBytes: os.freemem(),
    }) + "\n");
    lastSampleAt = at;
    return rows;
  }
  parentPort.on("message", sample => {
    if (sample.exception) {
      memory = sample.exception.memory;
      exceptions = sample.exception.count;
      snapshot("exception", sample.exception);
    } else {
      memory = sample.memory;
      resources = sample.resources;
      exceptions = sample.exceptions;
      eventLoopUtilization = sample.eventLoopUtilization;
    }
  });
  snapshot("startup");
  while (true) {
    if (await responds(port, timeoutMs)) {
      const event = failures ? "recovered" : !ready ? "ready" : null;
      ready = true;
      if (failures) record(`probe recovered after ${failures} failed probe(s)`);
      if (event) snapshot(event);
      failures = 0;
      stallStart = null;
    } else if (ready) {
      stallStart ??= { at: Date.now(), cpu: process.cpuUsage() };
      if (++failures === 1) {
        record("probe failed; workspace may be stalling");
        snapshot("probe-failed");
      }
      if (failures >= failureLimit) {
        const seconds = (Date.now() - stallStart.at) / 1000;
        const cpu = process.cpuUsage(stallStart.cpu);
        const cpuPercent = Math.round(((cpu.user + cpu.system) / 1e6 / Math.max(seconds, 1)) * 100);
        // Header first: a 2026-11-14 stall ran 5+ min with no report at all,
        // so nothing after this line may be trusted to finish.
        record(`Workspace stopped accepting HTTP requests for ${Math.round(seconds)} s; exiting for Runtime V2 recovery. ` +
          `process cpu=${cpuPercent}% of one core during the stall, rss=${mb(process.memoryUsage.rss())}, free system memory=${mb(os.freemem())}`);
        const sqlite = statement ? runningStatement(statement) : null;
        record(sqlite ? `main thread inside SQLite for ${(sqlite.runningMs / 1000).toFixed(1)} s: ${sqlite.sql}`
          : "no SQLite statement running on the main thread");
        // The first probe waited timeoutMs for its answer, so the server went quiet about that long before stallStart.
        const rows = snapshot("watchdog-restart");
        const stallAt = stallStart.at - timeoutMs;
        record(rows.length ? "recent requests, oldest first:\n" + rows.map(row =>
          `    ${((row.at - stallAt) / 1000).toFixed(1)} s from first missed probe  ${row.method} ${row.route}`).join("\n")
          : "no recent requests recorded");
        // The snapshot talks to the stuck thread. With that thread in native code
        // (a long synchronous query) it has never returned: four stalls out of four
        // by 2026-11-16 logged the header above and then neither a stack nor a kill,
        // the last one for twelve minutes. So the kill is armed first, in a process
        // that shares nothing with this one.
        const timer = armDashboardRecovery(timeoutMs + 2_000);
        // Never block on the inspector without a backup if process creation
        // already failed (e.g. Windows denied a spawn under commit pressure).
        if (timer?.pid) record(await mainThreadSnapshot(timeoutMs));
        // process.exit in a worker only exits that thread. Terminate this one
        // service process; its existing supervisor reaps it and restarts it.
        process.kill(process.pid, "SIGKILL");
        break;
      }
    }
    if (Date.now() - lastSampleAt >= 60_000) snapshot("sample");
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
