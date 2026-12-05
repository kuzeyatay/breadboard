import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { SystemDictation } from "../src/main/system-dictation";

test("dictation recovers a broken control pipe after the old helper exits and cancels retry on teardown", {
  skip: process.platform !== "win32",
}, t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children: Array<ReturnType<typeof child>> = [];
  function child() {
    return Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: 987, exitCode: null as number | null, signalCode: null, kill() { return true; },
    });
  }
  t.mock.method(childProcess, "spawn", () => { const next = child(); children.push(next); return next; });
  const service = Object.assign(Object.create(SystemDictation.prototype), {
    options: { log() {} }, helperRetryAttempt: 0,
    window: { isDestroyed: () => false, hide() {}, webContents: { isDestroyed: () => false, send() {} } },
  });
  service.startHelper();
  const first = children[0]!;
  assert.doesNotThrow(() => first.stderr.emit("error", new Error("diagnostics closed")));
  assert.equal(first.stdin.writableEnded, false);
  assert.doesNotThrow(() => first.stdout.emit("error", new Error("pipe closed")));
  assert.equal(first.stdin.writableEnded, true);
  t.mock.timers.tick(2_000);
  assert.equal(children.length, 1, "the previous helper still owns the keyboard");
  first.exitCode = 1;
  first.emit("exit", 1); first.emit("close", 1);
  t.mock.timers.tick(1_100);
  assert.equal(children.length, 2);
  const second = children[1]!;
  service.stopHelper();
  service.startHelper(); service.startHelper();
  assert.equal(children.length, 2, "a renderer reload must wait for the keyboard hooks to detach");
  second.exitCode = 1;
  second.emit("exit", 1); second.emit("close", 1);
  assert.equal(children.length, 3);
  const third = children[2]!;
  third.exitCode = 1;
  third.emit("exit", 1); third.emit("close", 1);
  service.stopHelper();
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 3);
});
