import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-teach-process-"));
process.env.BREADBOARD_DATA_DIR = root;
await import("../scripts/learn-worker-import-hook.mjs");
const fixture = { binary: async () => process.execPath, spawn };
globalThis.teachProcessFixture = fixture;
const stub = code => ({ url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true });
const imports = registerHooks({ resolve(name, context, next) {
  if (/\/teach\/(windows-computer|windows-capture|hermes-computer)\.ts$/.test(context.parentURL ?? "")) {
    if (name.endsWith("/windows-helper.ts")) return stub(`
      export const ensureHelperBinary = () => globalThis.teachProcessFixture.binary();
      export const helperAvailability = () => ({ available: true });
      export const helperChildEnvironment = () => process.env;`);
    if (name === "node:child_process") return stub("export const spawn = (...a) => globalThis.teachProcessFixture.spawn(...a)");
    if (name.endsWith("/external-runtime-process.ts")) return stub(`
      export const externalRuntimeSpawn = (...a) => globalThis.teachProcessFixture.spawn(...a);
      export const externalRuntimeSpawnSync = () => { throw Error('unexpected availability probe'); };`);
  }
  return next(name, context);
} });
const { WindowsComputerBackend } = await import("../src/lib/teach/windows-computer.ts");
const { HermesComputerBackend } = await import("../src/lib/teach/hermes-computer.ts");
const { WindowsDemonstrationCaptureBackend, hasActiveCapture, activeCaptureSessionIds } = await import("../src/lib/teach/windows-capture.ts");
imports.deregister();
after(() => { delete globalThis.teachProcessFixture; fs.rmSync(root, { recursive: true, force: true }); });

const child = source => spawn(process.execPath, ["-e", source], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
const echo = `
  const lines = require('node:readline').createInterface({input:process.stdin});
  let ready = false;
  lines.on('line', line => {
    const {id,op} = JSON.parse(line);
    if (op === 'exit') { lines.close(); return; }
    if (op === 'ping') {
      process.stdout.write('null\\n');
      setTimeout(() => { ready = true; console.log(JSON.stringify({id,ok:true})); }, 30);
    } else console.log(JSON.stringify({id,ok:ready,elements:[]}));
  });`;

for (const Backend of [WindowsComputerBackend, HermesComputerBackend]) {
  test(`${Backend.name} contains spawn failure, retries, and shares the startup handshake`, async t => {
    const backend = new Backend();
    t.after(() => backend.stop());
    fixture.binary = async () => process.execPath;
    fixture.spawn = () => spawn(path.join(root, "does-not-exist.exe"), [], { windowsHide: true });
    await assert.rejects(backend.observe(), { code: "ENOENT" });
    let launches = 0;
    fixture.spawn = () => { launches++; return child(echo); };
    const replies = await Promise.all([backend.observe(), backend.observe()]);
    assert.equal(launches, 1);
    assert.ok(replies.every(reply => reply.elements.length === 0));
    await Promise.all([backend.stop(), backend.stop()]);
    assert.equal(backend.processId(), null);
    await assert.rejects(backend.observe(), /stopped/);
  });

  test(`${Backend.name} recovers from a refused handshake and a worker dying with requests pending`, { timeout: 5_000 }, async t => {
    const backend = new Backend();
    t.after(() => backend.stop());
    fixture.binary = async () => process.execPath;
    fixture.spawn = () => child(`
      process.stdin.once('data', data => {
        console.log(JSON.stringify({id:JSON.parse(data).id, ok:false, error:'fixture unavailable'}));
      });`);
    await assert.rejects(backend.observe(), /fixture unavailable/);
    fixture.spawn = () => child(`
      let observations = 0;
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const {id,op} = JSON.parse(line);
        if (op === 'ping') console.log(JSON.stringify({id,ok:true}));
        else if (++observations === 2) process.exit(3);
      });`);
    await Promise.all([
      assert.rejects(backend.observe(), /exited \(3\)/),
      assert.rejects(backend.observe(), /exited \(3\)/),
    ]);
    fixture.spawn = () => child(echo);
    assert.deepEqual((await backend.observe()).elements, []);
  });
}

test("stopping while the Windows executable is being prepared prevents a later launch", async () => {
  const preparing = Promise.withResolvers();
  fixture.binary = () => preparing.promise;
  let launches = 0;
  fixture.spawn = () => { launches++; return child(echo); };
  const backend = new WindowsComputerBackend();
  const observation = assert.rejects(backend.observe(), /stopped/);
  await backend.stop();
  preparing.resolve(process.execPath);
  await observation;
  assert.equal(launches, 0);
});

const captureOptions = id => ({ sessionId: id, outputDirectory: path.join(root, id), captureFrames: false, maxFrames: 1, frameMaxWidth: 320 });

test("a recorder exiting before ready or cancelled during preparation leaves no active recording", { timeout: 4_000 }, async () => {
  const backend = new WindowsDemonstrationCaptureBackend();
  fixture.binary = async () => process.execPath;
  fixture.spawn = () => child("process.exit(0)");
  await assert.rejects(backend.start(captureOptions("early")), /closed before it was ready/);
  const prepared = Promise.withResolvers();
  fixture.binary = () => prepared.promise;
  fixture.spawn = () => { throw Error("cancelled recorder was launched"); };
  const attempt = assert.rejects(backend.start(captureOptions("cancel")), { name: "AbortError" });
  assert.ok(hasActiveCapture("cancel"), "orphan recovery must see a preparing recorder");
  assert.ok(activeCaptureSessionIds().includes("cancel"));
  await backend.cancel("cancel");
  assert.equal(hasActiveCapture("cancel"), false);
  prepared.resolve(process.execPath);
  await attempt;
  assert.equal(hasActiveCapture("cancel"), false);
});

test("cancel waits for a spawned recorder to close even before its ready handshake", { timeout: 5_000 }, async t => {
  const backend = new WindowsDemonstrationCaptureBackend();
  const spawned = Promise.withResolvers();
  fixture.binary = async () => process.execPath;
  fixture.spawn = () => {
    const recorder = child("setInterval(()=>{}, 1000)");
    t.after(() => { if (!recorder.killed) recorder.kill(); });
    spawned.resolve(recorder);
    return recorder;
  };
  const attempt = assert.rejects(backend.start(captureOptions("unready")), { name: "AbortError" });
  const recorder = await spawned.promise;
  let closed = false;
  recorder.once("close", () => { closed = true; });
  await backend.cancel("unready");
  assert.ok(closed);
  await attempt;
  assert.ok(!hasActiveCapture("unready"));
});

test("a failed recorder pipe is contained and concurrent finish and cancel share teardown", async t => {
  const backend = new WindowsDemonstrationCaptureBackend();
  let recorder;
  fixture.binary = async () => process.execPath;
  fixture.spawn = () => recorder = child(`
    console.log(JSON.stringify({status:'ready'}));
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      if (line === 'stop') setTimeout(() => process.exit(0), 30);
    });`);
  t.after(() => { if (recorder?.exitCode === null && recorder.signalCode === null) recorder.kill(); });
  await backend.start(captureOptions("pipe"));
  const closed = new Promise(resolve => recorder.once("close", resolve));
  recorder.stdin.destroy(Object.assign(new Error("broken fixture pipe"), { code: "EPIPE" }));
  await assert.rejects(backend.pause("pipe"));
  await closed;
  assert.equal(hasActiveCapture("pipe"), false);
  await backend.start(captureOptions("finish"));
  await Promise.all([backend.pause("finish"), backend.resume("finish")]);
  const [artifact] = await Promise.all([backend.stop("finish"), backend.cancel("finish")]);
  assert.equal(artifact.sessionId, "finish");
  assert.equal(hasActiveCapture("finish"), false);
});
