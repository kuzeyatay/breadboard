import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const source = readFileSync(new URL("../electron/session-sampler.ts", import.meta.url), "utf8");
const { sessionSampler } = await import("data:text/javascript;base64," +
  Buffer.from(stripTypeScriptTypes(source)).toString("base64"));

test("the session job counts exited children and grandchildren once and excludes the driver", {
  skip: process.platform !== "win32", timeout: 45_000,
}, async t => {
  const meter = await sessionSampler(resolve(import.meta.dirname, "../.."));
  t.after(() => meter.close());
  const burn = () => {
    const start = process.cpuUsage();
    while (process.cpuUsage(start).user < 250000) Math.sqrt(Math.random());
  };
  burn();
  const driver = await meter.totals();
  assert.equal(driver.launched, 0);
  assert(Math.abs(driver.cpuSeconds) < 0.06, JSON.stringify(driver));
  const child = `
    const {execFileSync} = require("node:child_process");
    const burn = ${burn};
    burn();
    const grand = execFileSync(process.execPath, ["-e", "("+burn+")();console.log(JSON.stringify(process.cpuUsage()))"],
      {encoding:"utf8", windowsHide:true});
    console.log(JSON.stringify([process.cpuUsage(),JSON.parse(grand)]));`;
  const reported = JSON.parse(execFileSync(process.execPath, ["-e", child], { encoding: "utf8", windowsHide: true }));
  const total = await meter.drained();
  const recorded = reported.reduce((sum, r) => sum + r.user + r.system, 0) / 1e6;
  t.diagnostic(JSON.stringify({total, recorded}));
  // Windows may create a console host alongside each Node executable.
  assert(total.launched >= 2 && total.launched <= 4);
  assert(total.cpuSeconds >= recorded - 0.06 && total.cpuSeconds <= recorded + 0.16, JSON.stringify({ total, recorded }));
  const alive = spawn(process.execPath, ["-e", "process.stdin.resume()", "isolated/chat-notifications/poll-worker.ts"],
    { windowsHide: true });
  const done = once(alive, "close");
  try {
    const sample = await meter.sample();
    const active = sample.processes.find(p => p.pid === alive.pid);
    assert(active?.privateWorkingSetBytes > 0);
    assert(active.started);
    assert.equal(active.role, "node");
    assert.equal(active.service, "chat-poll");
    assert(active.pageFaults > 0);
    assert(active.privateBytes > 0 && active.handles > 0);
    assert.equal(active.parentPid, process.pid);
    const next = (await meter.sample()).processes.find(p => p.pid === alive.pid);
    assert.equal(next.started, active.started);
    assert.equal(next.role, active.role);
    assert.equal(next.service, active.service);
    assert(next.cpuSeconds >= active.cpuSeconds && next.pageFaults >= active.pageFaults);
    assert(next.privateWorkingSetBytes > 0 && next.privateBytes > 0);
    assert(next.gpuSharedBytes === null || next.gpuSharedBytes >= 0);
    assert(!JSON.stringify(sample).includes("process.stdin.resume"));
    assert(!JSON.stringify(sample).includes("poll-worker.ts"));
    assert(!sample.processes.some(p => p.pid === process.pid));
  } finally { alive.stdin.end(); await done; }
  assert((await meter.drained()).launched > total.launched);
});
