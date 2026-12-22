import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { watchServiceStop } from "../scripts/runtime-v2-service-stop.mjs";

test("the stop reader releases the pipe and accepts only one bounded shutdown", () => {
  for (const kind of ["line", "overflow", "broken-pipe", "cancel", "tty"]) {
    const stream = new PassThrough();
    stream.isTTY = kind === "tty";
    let responses = 0;
    const detach = watchServiceStop(() => { responses++; }, { input: stream });
    if (kind === "cancel") detach();
    stream.write("é".repeat(512));
    assert.equal(responses, 0);
    if (kind === "broken-pipe") stream.emit("error", new Error("pipe closed"));
    else stream.write(kind === "overflow" ? "x" : "\n");
    stream.write("\n");
    detach();
    assert.equal(responses, kind === "cancel" || kind === "tty" ? 0 : 1);
    assert.equal(stream.listenerCount("data"), 0);
    assert.equal(stream.listenerCount("error"), 0);
    stream.destroy();
  }
});

function pythonFixture(root) {
  const id = "vibe-trading";
  const config = path.join(root, "runtime", id, "service-config.json");
  const python = path.join(root, "runtime-v2", "services", id, ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, "stand-in");
  fs.writeFileSync(config, JSON.stringify({
    schemaVersion: 1, serviceId: id, environment: {}, bindHost: "127.0.0.1",
    serviceAuthentication: "runtime-injected",
  }));
  return {
    BREADBOARD_MANAGED_PYTHON_SERVICE_CONFIG: config,
    BREADBOARD_MANAGED_PYTHON_EXECUTABLE: python,
    BREADBOARD_MANAGED_PYTHON_SOURCE_ROOT: root,
    BREADBOARD_MANAGED_PYTHON_SERVICE_ID: id,
    BREADBOARD_MANAGED_PYTHON_SERVICE_PORT: "12345",
    BREADBOARD_DATA_DIR: root,
    VIBE_TRADING_HOME: path.join(root, "runtime", id, "home"),
    VIBE_TRADING_SERVICE_API_KEY: "local-test-key-with-at-least-32-characters",
  };
}

// Only replace the target executable, inside the disposable wrapper process.
// Keep the real child process, pipes, process exit event and restart timer.
const preload = "data:text/javascript," + encodeURIComponent([
  'import cp from "node:child_process";',
  'import {syncBuiltinESMExports} from "node:module";',
  'const spawn = cp.spawn;',
  'cp.spawn = (binary, args, options) => spawn(process.execPath, ["-e",',
  '  "console.log(\\\"target-ready\\\"); setTimeout(() => process.exit(99), 8000)",',
  '], options);',
  'syncBuiltinESMExports();',
].join("\n"));

for (const [service, missing] of [["vlm-ocr", false], ["managed-python", false], ["vlm-ocr", true]]) {
  test(service + " accepts a Runtime stop " + (missing ? "during restart delay" : "while serving"), async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "service-stop-")));
    const isPython = service === "managed-python";
    const script = fileURLToPath(new URL("../scripts/runtime-v2-" + service + "-service.mjs", import.meta.url));
    const child = spawn(process.execPath, [
      ...(missing ? [] : ["--import", preload]),
      script, ...(isPython ? ["--service", "vibe-trading"] : []), "--port", "12345",
    ], {
      env: {
        SystemRoot: process.env.SystemRoot,
        ...(isPython ? pythonFixture(root) : {
          VLM_OCR_RUNTIME_MANAGED: "1",
          VLM_OCR_BASE_URL: "http://127.0.0.1:12345/v1",
          VLM_OCR_SERVER_BINARY: path.join(root, "missing-native-target"),
        }),
      },
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { text += chunk; });
    const exited = once(child, "exit");
    const ready = missing ? /restarting child 1\// : /target-ready/;
    try {
      for (let n = 0; n < 200 && !ready.test(text) && child.exitCode === null; ++n) await sleep(20);
      assert.match(text, ready);
      child.stdin.write('{"type":"stop","force":false}\n');
      const result = await Promise.race([exited, sleep(2200, null, { ref: false })]);
      assert.deepEqual(result, [0, null], text);
      assert.doesNotMatch(text, /restarting child 2\//);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
}

for (const [scenario, expected, attempts] of [
  ["failed-kill", "denied-recycle", 1],
  ["retry-throws", "attempt-3", 3],
  ["lost-log-reader", "reader-gone", 1],
  ["normal-recycle", "attempt-2", 2],
  ["local-idle-option", "idle-ready", 1],
  ["legacy-idle-option", "fallback-ready", 2],
  ["permanent-failure", "exhausted", 4],
]) {
  test("OCR supervises its child across " + scenario, { timeout: 20_000 }, async () => {
    const script = fileURLToPath(new URL("../scripts/runtime-v2-vlm-ocr-service.mjs", import.meta.url));
    const hook = "data:text/javascript," + encodeURIComponent([
      'import cp from "node:child_process";',
      'import {syncBuiltinESMExports} from "node:module";',
      'const spawn = cp.spawn;',
      'let count = 0;',
      'cp.spawn = (binary, args, options) => {',
      '  count++;',
      '  console.error("attempt-" + count);',
      '  if (process.env.SCENARIO.endsWith("-idle-option")) {',
      '    const index = args.indexOf("--sleep-idle-seconds");',
      '    if (!args.includes("--model") || !args.includes("--mmproj")) throw Error("missing weights");',
      '    if (count === 1 && (index < 0 || args[index + 1] !== "300")) throw Error("idle timeout missing");',
      '    if (process.env.SCENARIO === "legacy-idle-option" && count === 1) {',
      '      const bad = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 200)"], options);',
      '      setTimeout(() => {',
      '        bad.stderr.emit("data", Buffer.from("error: invalid argument: --sleep-"));',
      '        bad.stderr.emit("data", Buffer.from("idle-seconds"));',
      '      }, 50);',
      '      return bad;',
      '    }',
      '    if (count > 1 && (index >= 0 || args.includes("300"))) throw Error("unexpected idle option");',
      '    console.error(count === 1 ? "idle-ready" : "fallback-ready");',
      '  } else if (args.includes("--sleep-idle-seconds")) throw Error("unexpected remote idle option");',
      '  if (process.env.SCENARIO === "permanent-failure") throw Error("not available");',
      '  if (process.env.SCENARIO === "retry-throws" && count === 2) throw Error("process busy");',
      '  const run = process.env.SCENARIO === "retry-throws" && count === 1 ? "process.exit(1)" :',
      '    "console.error(\\\"target-ready\\\"); setTimeout(() => process.exit(99), 8000)";',
      '  const child = spawn(process.execPath, ["-e", run], options);',
      '  if (process.env.SCENARIO === "normal-recycle" && count === 1) {',
      '    setTimeout(() => {',
      '      child.stderr.emit("data", Buffer.from("slot      release:".repeat(191) + "slot      rele"));',
      '      child.stderr.emit("data", Buffer.from("ase:"));',
      '    }, 150);',
      '  }',
      '  if (process.env.SCENARIO === "failed-kill") {',
      '    const kill = child.kill.bind(child);',
      '    child.kill = () => {',
      '      child.kill = kill;',
      '      console.error("denied-recycle");',
      '      child.emit("error", Object.assign(new Error("kill failed"), {code:"EPERM"}));',
      '      return false;',
      '    };',
      '    setTimeout(() => child.stderr.emit("data", Buffer.from("slot      release:".repeat(192))), 150);',
      '  }',
      '  if (process.env.SCENARIO === "lost-log-reader") {',
      '    setTimeout(() => {',
      '      console.error("reader-gone");',
      '      process.stdout.emit("error", Object.assign(Error("closed"), {code:"EPIPE"}));',
      '    }, 100);',
      '  }',
      '  return child;',
      '};',
      'syncBuiltinESMExports();',
    ].join("\n"));
    const child = spawn(process.execPath, ["--import", hook, script, "--port", "12345"], {
      env: {
        SystemRoot: process.env.SystemRoot, SCENARIO: scenario,
        ...(scenario.endsWith("-idle-option") ? {
          VLM_OCR_MODEL_PATH: "model.gguf", VLM_OCR_MMPROJ_PATH: "projector.gguf",
        } : {}),
        VLM_OCR_RUNTIME_MANAGED: "1", VLM_OCR_BASE_URL: "http://127.0.0.1:12345/v1",
      },
      stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
    });
    let text = "";
    child.stderr.on("data", chunk => { text += chunk; });
    const exited = once(child, "exit");
    try {
      for (let n = 0; n < 600 && !text.includes(expected) && child.exitCode === null; ++n) await sleep(20);
      await sleep(scenario === "failed-kill" ? 1300 : 250);
      assert.ok(text.includes(expected), text.slice(-400));
      assert.equal(text.match(/attempt-\d/g)?.length, attempts, text.slice(-400));
      if (scenario === "permanent-failure") {
        assert.deepEqual(await Promise.race([exited, sleep(2200, null, { ref: false })]), [1, null]);
        return;
      }
      assert.equal(child.exitCode, null, text.slice(-400));
      child.stdin.write('{"type":"stop","force":false}\n');
      assert.deepEqual(await Promise.race([exited, sleep(2200, null, { ref: false })]), [0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  });
}
