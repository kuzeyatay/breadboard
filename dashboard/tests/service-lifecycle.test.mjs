import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ServiceLifecycle, waitForServiceReady } from "../src/lib/service-lifecycle.ts";
import { waitForOpenworkListener } from "../src/lib/openwork/service-startup.ts";

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 111,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    signals: [],
    kill(signal) {
      this.signals.push(signal);
      queueMicrotask(() => {
        if (this.signalCode !== null) return;
        this.signalCode = signal;
        this.emit("exit", null, signal);
      });
      return true;
    },
  });
  return child;
}

test("a startup that completes after Stop still rejects and reaps its child", async () => {
  const service = new ServiceLifecycle();
  const child = fixture();
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const result = service.ensure("one", async startup => {
    startup.own(child);
    started.resolve();
    await late.promise;
    return "stale";
  });
  await started.promise;
  const stopped = service.stop(async () => {});
  late.resolve();
  await stopped;
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(child.signalCode, "SIGKILL");
});

test("a new start requested by an abort listener waits for shutdown", async () => {
  const service = new ServiceLifecycle();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  let restart;
  const result = service.ensure("same", async ({ signal }) => {
    started.resolve();
    await new Promise((_, reject) => signal.addEventListener("abort", () => {
      restart = service.ensure("same", async () => events.push("start"));
      reject(signal.reason);
    }, { once: true }));
  });
  await started.promise;
  const stopped = service.stop(async () => {
    await release.promise;
    events.push("end");
  });
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(events, []);
  release.resolve();
  await stopped;
  await restart;
  assert.deepEqual(events, ["end", "start"]);
});

test("a synchronous failure during release rejects Stop without blocking later starts", async () => {
  const service = new ServiceLifecycle();
  const stop = service.stop(() => { throw new Error("release failed"); });
  await assert.rejects(stop, /release failed/);
  assert.equal(await service.ensure("again", async () => "ok"), "ok");
});

test("overlapping child cleanup joins the same confirmed exit", async () => {
  const service = new ServiceLifecycle();
  const child = fixture();
  await Promise.all([service.retire([child, child]), service.retire([child], true)]);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.equal(child.signalCode, "SIGTERM");
  assert.equal(child.listenerCount("exit"), 0);
});

test("a failed kill blocks the next start until a forced retry confirms exit", async () => {
  const service = new ServiceLifecycle();
  const child = fixture();
  const kill = child.kill;
  child.kill = () => { throw Object.assign(new Error("still alive"), { code: "EPERM" }); };
  await assert.rejects(service.retire([child]), /still alive/);
  let starts = 0;
  const start = () => service.ensure("replacement", async () => {
    starts++;
    return child.signalCode;
  });
  await assert.rejects(start(), /still alive/);
  assert.equal(starts, 0);
  child.kill = kill;
  assert.equal(await start(), "SIGKILL");
  assert.equal(starts, 1);
});

test("broken child log pipes after readiness do not crash the host", async () => {
  const service = new ServiceLifecycle();
  const child = fixture();
  await service.ensure("one", async startup => startup.own(child));
  for (const pipe of [child.stdout, child.stderr]) {
    assert.doesNotThrow(() => pipe.emit("error", new Error("pipe closed")));
  }
  await service.stop(() => service.retire([child]));
});

for (const reason of ["timeout", "stop", "exit"]) {
  test("readiness releases an uncooperative probe on " + reason, async () => {
    const child = fixture();
    const controller = new AbortController();
    const gate = Promise.withResolvers();
    const log = () => "ending";
    const waiting = waitForServiceReady(child, controller.signal, reason === "timeout" ? 25 : 5_000,
      1, "Example", log, () => gate.promise);
    const expected = reason === "stop" ? { name: "AbortError" }
      : reason === "exit" ? /exited before readiness \(1\). ending/ : /did not become ready in time. ending/;
    const rejected = assert.rejects(waiting, expected);
    if (reason === "stop") controller.abort();
    if (reason === "exit") {
      child.exitCode = 1;
      child.emit("exit", 1, null);
    }
    let fellBack = false;
    const timer = setTimeout(() => { fellBack = true; gate.resolve(false); }, 350);
    try {
      await rejected;
      assert.equal(child.listenerCount("exit"), 0);
      assert.equal(child.listenerCount("error"), 0);
      assert.equal(fellBack, false, "probe should not need to return");
    } finally {
      clearTimeout(timer);
      gate.resolve(false);
    }
  });
}

test("failed log collection cannot replace the readiness failure", async () => {
  const child = fixture();
  child.exitCode = 78;
  await assert.rejects(waitForServiceReady(child, new AbortController().signal, 100, 1,
    "Example", () => { throw new Error("log closed"); }, async () => true),
  /Example exited before readiness \(78\)/);
});

test("OpenWork reports a process which already exited before listener setup", async () => {
  const child = fixture();
  child.exitCode = 62;
  await assert.rejects(waitForOpenworkListener(child, "openwork", 8123, 80, "OpenWork"),
    /exited before readiness \(62\)/);
  assert.deepEqual(child.signals, []);
});
