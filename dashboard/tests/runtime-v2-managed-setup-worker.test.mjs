import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

import {
  MANAGED_SETUP_OPERATIONS,
  executeManagedSetup as executeManagedSetupWithExclusion,
  installPinnedComponent,
  managedNpmLauncher,
  managedUvLinkMode,
  prepareHyperframesBrowser,
  runManagedSetupCommand,
  validateManagedSetupRequest,
} from "../scripts/runtime-v2-managed-setup-executor.mjs";
import { BULK_READY_MARKER, managedPayloadRoot, markManagedPayloadReady } from "../scripts/runtime-v2-bulk-paths.mjs";
import {
  loadRuntimeV2ManagedSetupLaunch,
  parseRuntimeV2ManagedSetupStopRecord,
} from "../scripts/runtime-v2-managed-setup-worker.mjs";

// Recipe tests model a worker launched by the native admission owner. Separate
// exclusion tests exercise the fail-closed path for older supervisors.
function executeManagedSetup(request, options) {
  return executeManagedSetupWithExclusion(request, {
    ...options,
    env: { ...(options.env ?? process.env), BREADBOARD_MANAGED_SETUP_EXCLUSION: "2" },
  });
}

const dashboardRoot = path.resolve(import.meta.dirname, "..");
const repositoryRoot = path.dirname(dashboardRoot);
const npmArguments = args => path.basename(args[0] ?? "") === "npm-cli.js" ? args.slice(1) : args;
const workerPath = path.join(
  dashboardRoot,
  "scripts",
  "runtime-v2-managed-setup-worker.mjs",
);

function jobFixture(request = {
  protocolVersion: 1,
  operation: "audio-analyzer",
  action: "check",
}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-managed-setup-job-"));
  const identity = {
    jobId: "job_managed_setup",
    attempt: 1,
    workerInstanceId: "worker_managed_setup",
  };
  const jobRoot = path.join(dataRoot, "runtime", "jobs", identity.jobId);
  const attemptRoot = path.join(jobRoot, "attempts", "1", identity.workerInstanceId);
  fs.mkdirSync(path.join(attemptRoot, "workspace"), { recursive: true });
  fs.writeFileSync(path.join(jobRoot, "input.json"), `${JSON.stringify(request)}\n`);
  fs.writeFileSync(
    path.join(attemptRoot, "start.json"),
    `${JSON.stringify({
      protocolVersion: 1,
      identity,
      executionScope: { userId: 29, gardenId: null, conversationId: null },
      inputManifestPath: `runtime/jobs/${identity.jobId}/input.json`,
      inputBlobs: [],
      workspacePath: `runtime/jobs/${identity.jobId}/attempts/1/${identity.workerInstanceId}/workspace`,
      checkpointPath: `runtime/jobs/${identity.jobId}/checkpoint.json`,
      resultPath: `runtime/jobs/${identity.jobId}/result.json`,
    })}\n`,
  );
  return { dataRoot, identity, jobRoot, attemptRoot };
}

function fakeChild(output, after, code = 0) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  setImmediate(() => {
    after?.();
    if (output) child.stdout.write(output);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", code, null);
  });
  return child;
}

test("Swarmholler stages both indexes on the bulk drive, reuses them and cleans up interrupted builds", async t => {
  const { dataRoot } = jobFixture();
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const bulk = path.join(dataRoot, "large");
  fs.mkdirSync(bulk);
  fs.writeFileSync(path.join(dataRoot, process.platform === "win32" ? "uv.exe" : "uv"), "");
  const env = { PATH: dataRoot, BREADBOARD_BULK_DATA_DIR: bulk };
  const relative = "runtime-v2/toolchains/swarmholler";
  const target = path.join(bulk, relative);
  const request = { protocolVersion: 1, operation: "swarmholler", action: "install" };
  let launches = 0;
  let bytes = 1024;
  t.mock.method(fs, "statfsSync", () => ({ bavail: bytes, bsize: 1 }));
  const run = () => executeManagedSetup(request, {
    dataRoot, appRoot: repositoryRoot, env, signal: new AbortController().signal,
    spawnImpl: (_command, args, { cwd }) => {
      launches++;
      assert.equal(path.dirname(cwd), path.dirname(target));
      assert.equal(path.basename(args.at(-2)), "swarmholler-setup.py");
      assert.equal(args.at(-1), cwd);
      fs.writeFileSync(path.join(cwd, "swarmholler.db"), "base");
      if (launches === 1) return fakeChild("", undefined, 1);
      fs.writeFileSync(path.join(cwd, "zlib3.db"), "second");
      return fakeChild("");
    },
  });
  await assert.rejects(run(), { code: "setup_disk_space" });
  assert.equal(launches, 0);
  bytes = 7 * 1024 ** 3;
  assert.equal((await run()).ok, false);
  assert.deepEqual(fs.readdirSync(path.dirname(target)).filter(name => name.includes("swarmholler")), []);
  assert.equal((await run()).ok, true);
  assert.equal(managedPayloadRoot(dataRoot, relative, env), target);
  assert.equal((await run()).ok, true);
  assert.equal(launches, 2);
});

test("a managed setup command retains its exit status when stderr closes and rejects incomplete machine output", async () => {
  for (const stream of ["stderr", "stdout"]) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const done = runManagedSetupCommand("test", [], {cwd: os.tmpdir(), env: {}, platform: "linux", signal: new AbortController().signal,
      timeoutMs: 2000, spawnImpl: () => child});
    try { assert.doesNotThrow(() => child[stream].emit("error", new Error("pipe disconnected"))); }
    finally { child.emit("close", 0, null); }
    const result = await done;
    if (stream === "stderr") assert.equal(result.code, 0);
    else {
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /output/i);
    }
  }
});

test("a setup deadline stays a failure if the child exits cleanly while handling termination", async () => {
  const child = new EventEmitter();
  const keepAlive = setTimeout(() => child.emit("close", 0, null), 2000);
  let terminated = false;
  child.kill = () => { terminated = true; setImmediate(() => child.emit("close", 0, null)); return true; };
  try {
    const result = await runManagedSetupCommand("test", [], {cwd: os.tmpdir(), env: {}, platform: "linux", signal: new AbortController().signal,
      timeoutMs: 20, spawnImpl: () => child});
    assert.ok(terminated && result.timedOut);
    assert.notEqual(result.code, 0);
  } finally { clearTimeout(keepAlive); }
});

test("a setup child error waits for close before a retry can reuse its files", async () => {
  const child = new EventEmitter();
  const done = runManagedSetupCommand("test", [], {cwd: os.tmpdir(), env: {}, platform: "linux", signal: new AbortController().signal,
    timeoutMs: 2000, spawnImpl: () => child});
  let finished = false;
  const result = assert.rejects(done, /process failure/).then(() => { finished = true; });
  child.emit("error", new Error("process failure"));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
  } finally { child.emit("close", 1, null); await result; }
});

test("managed setup launches validated Windows Python paths without extended namespace semantics", async () => {
  const result = await runManagedSetupCommand(String.raw`\\?\D:\BreadboardLargeFiles\.venv\Scripts\python.exe`, ["-c", "from Crypto.Cipher import AES"], {
    cwd: String.raw`\\?\C:\Breadboard\stock`, platform: "win32",
    env: {}, signal: new AbortController().signal, timeoutMs: 1000,
    spawnImpl: (executable, args, options) => {
      assert.equal(executable, String.raw`D:\BreadboardLargeFiles\.venv\Scripts\python.exe`);
      assert.equal(options.cwd, String.raw`C:\Breadboard\stock`);
      assert.deepEqual(args, ["-c", "from Crypto.Cipher import AES"]);
      assert.equal(options.shell, false);
      return fakeChild("ok");
    },
  });
  assert.equal(result.code, 0);
});

test("managed setup runs a Windows Node entrypoint supplied as a native canonical path", { skip: process.platform !== "win32" }, async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-setup-node-path-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const script = path.join(fixture, "entry.cjs");
  fs.writeFileSync(script, "process.stdout.write('BREADBOARD_NODE_ENTRY_OK')");
  const result = await runManagedSetupCommand(path.toNamespacedPath(process.execPath), [path.toNamespacedPath(script)], {
    cwd: path.toNamespacedPath(fixture), env: process.env,
    signal: new AbortController().signal, timeoutMs: 10_000,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "BREADBOARD_NODE_ENTRY_OK");
});

test("managed browser installation preserves the cache location with an ordinary Windows path", async () => {
  const env = { PLAYWRIGHT_BROWSERS_PATH: String.raw`\\?\D:\BreadboardLargeFiles\browsers`, UNRELATED: "unchanged" };
  const result = await runManagedSetupCommand("node.exe", ["playwright.js", "install", "chromium"], {
    cwd: String.raw`C:\Breadboard`, platform: "win32", env,
    signal: new AbortController().signal, timeoutMs: 1000,
    spawnImpl: (_executable, _args, options) => {
      assert.equal(options.env.PLAYWRIGHT_BROWSERS_PATH, String.raw`D:\BreadboardLargeFiles\browsers`);
      assert.equal(options.env.UNRELATED, "unchanged");
      return fakeChild("browser ready");
    },
  });
  assert.equal(result.code, 0);
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, String.raw`\\?\D:\BreadboardLargeFiles\browsers`);
});

test("the operation registry is closed and rejects extra request fields", () => {
    assert.deepEqual(Object.keys(MANAGED_SETUP_OPERATIONS).sort(), [
      "acestep",
    "audio-analyzer",
    "bolt-slides",
    "cad",
    "career-ops",
    "claude-code",
    "codex",
    "colpali",
    "comfyui",
    "deep-tutor",
    "deer-flow",
    "google-images",
    "humanizer",
    "hyperframes",
    "legal",
    "matraix",
    "money-printer",
    "openexecutive",
    "openmontage",
    "openscience",
    "openwork",
    "resource2skill",
    "resource2skill-frames",
    "shorts",
    "stock-analyst",
    "subsai",
    "swarmholler",
    "tradingagents",
    "vibe-trading",
    "vlm-ocr",
    "voicebox",
    "wardrobe",
  ]);
  assert.deepEqual(
    validateManagedSetupRequest({
      protocolVersion: 1,
      operation: "legal",
      action: "install",
    }),
    { protocolVersion: 1, operation: "legal", action: "install" },
  );
  assert.throws(
    () => validateManagedSetupRequest({
      protocolVersion: 1,
      operation: "legal",
      action: "install",
      command: "anything",
    }),
    /request is invalid/u,
  );
  assert.throws(
    () => validateManagedSetupRequest({
      protocolVersion: 1,
      operation: "arbitrary-shell",
      action: "install",
    }),
    /request is invalid/u,
  );
});

test("launch identity, user scope, identity-bound paths, and zero blobs are exact", (t) => {
  const current = jobFixture();
  t.after(() => fs.rmSync(current.dataRoot, { recursive: true, force: true }));
  const launch = loadRuntimeV2ManagedSetupLaunch(["start.json"], current.attemptRoot);
  assert.deepEqual(launch.identity, current.identity);
  assert.deepEqual(launch.executionScope, {
    userId: 29,
    gardenId: null,
    conversationId: null,
  });
  assert.deepEqual(launch.request, {
    protocolVersion: 1,
    operation: "audio-analyzer",
    action: "check",
  });

  const manifestPath = path.join(current.attemptRoot, "start.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.inputBlobs = [{ blobId: "forged" }];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(
    () => loadRuntimeV2ManagedSetupLaunch(["start.json"], current.attemptRoot),
    /unsupported shape/u,
  );
});

test("the cancellation record is exact, single-line, and bounded", () => {
  assert.deepEqual(
    parseRuntimeV2ManagedSetupStopRecord('{"type":"stop","force":false}\n'),
    { type: "stop", force: false },
  );
  assert.throws(
    () => parseRuntimeV2ManagedSetupStopRecord('{"type":"stop","force":true}\n'),
    /invalid/u,
  );
  assert.throws(
    () => parseRuntimeV2ManagedSetupStopRecord('{"type":"stop","force":false}\n{}\n'),
    /invalid/u,
  );
});

test("a managed Python install uses only an attached child and a data-root venv", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-managed-python-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-managed-python-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));

  const sourceRoot = path.join(appRoot, "harvey-labs");
  for (const relative of [
    ["harness", "agent_loop.py"],
    ["harness", "tools.py"],
    ["harness", "system_prompt.md"],
    ["sandbox", "sandbox.py"],
  ]) {
    const target = path.join(sourceRoot, ...relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "# fixture\n");
  }
  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const uv = path.join(tools, process.platform === "win32" ? "uv.EXE" : "uv");
  fs.writeFileSync(uv, "fixture");
  const launches = [];
  const expectedVenv = path.join(dataRoot, "runtime-v2", "services", "legal", ".venv");
  const expectedPython = process.platform === "win32"
    ? path.join(expectedVenv, "Scripts", "python.exe")
    : path.join(expectedVenv, "bin", "python");
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const creating = args[0] === "venv";
    const verifying = command === expectedPython;
    return fakeChild(verifying ? "ok\n" : "", creating
      ? () => {
          fs.mkdirSync(path.dirname(expectedPython), { recursive: true });
          fs.writeFileSync(expectedPython, "fixture python");
        }
      : undefined);
  };

  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "legal", action: "install" },
    {
      dataRoot,
      appRoot,
      env: {
        PATH: tools,
        PATHEXT: ".EXE",
        OPENAI_API_KEY: "provider-secret",
        BREADBOARD_MANAGED_SETUP_EXCLUSION: "2",
        BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
      },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(expectedPython), true);
  assert.equal(fs.existsSync(path.join(sourceRoot, ".venv")), false);
  assert.equal(launches.length, 3);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
    assert.equal(launch.options.env.PYTHONDONTWRITEBYTECODE, "1");
  }
  assert.deepEqual(launches[0].args.slice(0, 3), ["venv", "--python", "3.13"]);
  assert.equal(launches[0].args[3], expectedVenv);
});

function checkAudioFixture(t, spawnImpl, signal = AbortSignal.timeout(5_000)) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-audio-probe-"));
  t.after(() => fs.rmSync(dataRoot, {recursive:true, force:true}));
  const directory = path.join(dataRoot, "runtime-v2", "audio-analyzer", "bin");
  fs.mkdirSync(directory, {recursive:true});
  fs.writeFileSync(path.join(directory, process.platform === "win32" ? "mcp-server.exe" : "mcp-server"), "fixture");
  return executeManagedSetup({protocolVersion:1, operation:"audio-analyzer", action:"check"}, {
    dataRoot, appRoot:dataRoot, env:{}, signal, spawnImpl,
  });
}

test("audio setup requires the response to its own initialize request", async t => {
  for (const response of [
    {jsonrpc:"2.0", id:1, error:{message:"serverInfo", code:-32603}},
    {jsonrpc:"2.0", id:2, result:{serverInfo:{name:"other", version:"1"}}},
  ]) {
    const result = await checkAudioFixture(t, (_cmd, _args, options) => spawn(process.execPath, [
      "-e", "process.stdin.resume(); process.stdout.write(" + JSON.stringify(JSON.stringify(response) + "\n") + ")",
    ], options));
    assert.equal(result.ok, false);
  }
});

test("audio setup completes an actual stdio handshake with a noisy child", async t => {
  let closed = false;
  const result = await checkAudioFixture(t, (_cmd, _args, options) => {
    const child = spawn(process.execPath, ["-e", `
      let input = "";
      process.stdin.on("data", data => input += data);
      process.stdin.on("end", () => {
        const request = JSON.parse(input);
        process.stderr.write("x".repeat(4 * 1024 * 1024), () => {
          process.stdout.write(JSON.stringify({jsonrpc:"2.0", id:request.id, result:{protocolVersion:"2025-06-18",
            capabilities:{tools:{}}, serverInfo:{name:"fixture",version:"1"}}}) + "\\n");
        });
      });
    `], options);
    child.once("close", () => { closed = true; });
    return child;
  });
  assert.ok(result.ok);
  assert.ok(closed, "the probe is reaped before setup returns");
});

test("audio setup reports an early closed stdin as an unavailable service", async t => {
  const result = await checkAudioFixture(t, () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new Writable({write(_chunk, _encoding, callback) {
      callback(Object.assign(new Error("child closed stdin"), {code:"EPIPE"}));
    }});
    child.kill = () => true;
    setImmediate(() => child.emit("close", 1));
    return child;
  });
  assert.equal(result.ok, false);
});

test("a failed audio binary verification preserves both previously installed files", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-audio-repair-"));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const bin = path.join(root, "runtime-v2/audio-analyzer/bin");
  const tools = path.join(root, "fixture-tools");
  const source = path.join(root, "audio-analyzer-rs");
  for (const dir of [bin, tools, source]) fs.mkdirSync(dir, {recursive:true});
  const ext = process.platform === "win32" ? ".exe" : "";
  const names = [`mcp-server${ext}`, `cli${ext}`];
  for (const name of names) fs.writeFileSync(path.join(bin, name), "previous-" + name);
  fs.writeFileSync(path.join(tools, "cargo" + ext), "fixture");
  fs.writeFileSync(path.join(source, "Cargo.toml"), "fixture");
  const result = await executeManagedSetup({protocolVersion:1,operation:"audio-analyzer",action:"install"}, {
    dataRoot:root, appRoot:root, env:{PATH:tools, PATHEXT:".EXE"}, signal:new AbortController().signal,
    fetchImpl: async () => new Response(null, {status:503}),
    spawnImpl(_command,args,options) {
      return fakeChild("", () => {
        if (args[0] !== "build") return;
        const built = path.join(options.env.CARGO_TARGET_DIR, "release");
        fs.mkdirSync(built, {recursive:true});
        for (const name of names) fs.writeFileSync(path.join(built, name), "broken replacement");
      });
    },
  }).catch(error => ({ok:false, code:error.code}));
  assert.equal(result.ok, false);
  for (const name of names) assert.equal(fs.readFileSync(path.join(bin, name), "utf8"), "previous-" + name);
});

test("audio repair replaces the pair when only the MCP server survived and preserves other files", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "audio-repair-pair-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const bin = path.join(root,"runtime-v2/audio-analyzer/bin");
  const tools = path.join(root,"tools");
  const source = path.join(root,"audio-analyzer-rs");
  for (const dir of [bin,tools,source]) fs.mkdirSync(dir,{recursive:true});
  const ext = process.platform === "win32" ? ".exe" : "";
  const names = ["mcp-server"+ext,"cli"+ext];
  fs.writeFileSync(path.join(bin,names[0]),"old working server");
  fs.writeFileSync(path.join(bin,"local-notes"),"keep");
  fs.writeFileSync(path.join(tools,"cargo"+ext),"fixture");
  fs.writeFileSync(path.join(source,"Cargo.toml"),"fixture");
  const response = {jsonrpc:"2.0",id:1,result:{protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"audio",version:"1"}}};
  const result = await executeManagedSetup({protocolVersion:1,operation:"audio-analyzer",action:"install"}, {
    dataRoot:root,appRoot:root,env:{PATH:tools,PATHEXT:".EXE"},signal:AbortSignal.timeout(10000),
    fetchImpl:() => assert.fail("successful build requested a download"),
    spawnImpl(command,args,options) {
      if (args[0] !== "build") return fakeChild(JSON.stringify(response)+"\n");
      return fakeChild("", () => {
        const built = path.join(options.env.CARGO_TARGET_DIR,"release");
        fs.mkdirSync(built,{recursive:true});
        for (const name of names) fs.writeFileSync(path.join(built,name),"new "+name);
      });
    },
  });
  assert.ok(result.ok);
  for (const name of names) assert.equal(fs.readFileSync(path.join(bin,name),"utf8"),"new "+name);
  assert.equal(fs.readFileSync(path.join(bin,"local-notes"),"utf8"),"keep");
});

test("rejected installer downloads close unread HTTP response bodies", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-rejected-download-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  for (const [operation, status, headers, code] of [
    ["audio-analyzer", 503, {}, "setup_download_failed"],
    ["audio-analyzer", 200, {"content-length": String(513 * 1024 * 1024)}, "setup_download_too_large"],
    ["voicebox", 503, {}, "setup_download_failed"],
  ]) {
    let cancelled = false;
    await assert.rejects(executeManagedSetup({protocolVersion:1, operation, action:operation === "audio-analyzer" ? "download" : "install"}, {
      dataRoot:root, appRoot:root, env:{}, signal:new AbortController().signal,
      fetchImpl: async () => new Response(new ReadableStream({cancel() { cancelled = true; }}), {status, headers}),
    }), {code});
    assert.ok(cancelled, operation);
  }
});

test("offline Voicebox replacement preserves the previous executable", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voicebox-offline-replace-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const installed = path.join(root, "runtime-v2/toolchains/voicebox/voicebox-server.exe");
  fs.mkdirSync(path.dirname(installed), {recursive:true});
  fs.writeFileSync(installed, "previous release");
  await assert.rejects(executeManagedSetup({protocolVersion:1, operation:"voicebox", action:"install"}, {
    dataRoot:root, appRoot:root, env:{}, signal:new AbortController().signal,
    fetchImpl: async () => new Response("offline", {status:503}),
  }), {code:"setup_download_failed"});
  assert.equal(fs.readFileSync(installed, "utf8"), "previous release");
});

function pinnedFile(name, bytes) {
  return { name, url: "https://fixtures.invalid/" + name, size: Buffer.byteLength(bytes),
    sha256: createHash("sha256").update(bytes).digest("hex").toUpperCase() };
}

function pinnedInstallFixture(t, payload, oldFiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-pinned-install-"));
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:3}));
  const dataRoot = path.join(root, "Data");
  fs.mkdirSync(dataRoot);
  const env = {BREADBOARD_BULK_DATA_DIR:path.join(root, "bulk")};
  const target = path.join(env.BREADBOARD_BULK_DATA_DIR, payload);
  fs.mkdirSync(path.join(target, "local"), {recursive:true});
  for (const [file, bytes] of Object.entries(oldFiles)) {
    fs.mkdirSync(path.dirname(path.join(target, file)), {recursive:true});
    fs.writeFileSync(path.join(target, file), bytes);
  }
  fs.writeFileSync(path.join(target, "local", "notes"), "keep local data");
  markManagedPayloadReady(dataRoot, payload, env);
  return {target, context:{dataRoot, env, signal:new AbortController().signal}};
}

test("updating paired OCR files preserves the previous release and receipt through a failed second download", async t => {
  const names = ["HunyuanOCR-Q8_0.gguf", "mmproj-HunyuanOCR-Q8_0.gguf"];
  const payload = "runtime-v2/toolchains/vlm-ocr-models";
  const spec = {displayName:"OCR", payload, files:names.map(name => pinnedFile(name, "new " + name))};
  const {target, context} = pinnedInstallFixture(t, payload, Object.fromEntries(names.map(name => [name, "old " + name])));
  const receipt = fs.readFileSync(path.join(target, BULK_READY_MARKER));
  const requests = [];
  let online = false;
  context.fetchImpl = async url => {
    const name = new URL(url).pathname.slice(1);
    requests.push(name);
    return !online && name === names[1] ? new Response(null, {status:503}) : new Response("new " + name);
  };
  await assert.rejects(installPinnedComponent("vlm-ocr", spec, context), {code:"setup_download_failed"});
  assert.deepEqual(requests, names);
  for (const name of names) assert.equal(fs.readFileSync(path.join(target, name), "utf8"), "old " + name);
  assert.deepEqual(fs.readFileSync(path.join(target, BULK_READY_MARKER)), receipt);
  assert.equal(managedPayloadRoot(context.dataRoot, payload, context.env), target);
  online = true;
  await installPinnedComponent("vlm-ocr", spec, context);
  for (const name of names) assert.equal(fs.readFileSync(path.join(target, name), "utf8"), "new " + name);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
  requests.length = 0;
  await installPinnedComponent("vlm-ocr", spec, context);
  assert.deepEqual(requests, []);
  fs.writeFileSync(path.join(target, names[1]), "corrupt");
  await installPinnedComponent("vlm-ocr", spec, context);
  assert.deepEqual(requests, [names[1]]);
  assert.equal(fs.readFileSync(path.join(target, names[0]), "utf8"), "new " + names[0]);
  assert.equal(fs.readFileSync(path.join(target, "local", "notes"), "utf8"), "keep local data");
});

test("a worker interrupted between directory renames recovers the prior Voicebox offline", async t => {
  const payload = "runtime-v2/toolchains/voicebox";
  const name = "voicebox-server.exe";
  const {target, context} = pinnedInstallFixture(t, payload, {[name]:"old"});
  const spec = {displayName:"Voicebox", payload, files:[pinnedFile(name, "new")]};
  // Exit immediately after the actual rename. No catch/finally in the worker runs.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { installPinnedComponent } from "./scripts/runtime-v2-managed-setup-executor.mjs";
    const [target, dataRoot, env, spec] = JSON.parse(process.argv[1]);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (from === target) process.exit(41);
    };
    await installPinnedComponent("voicebox", spec, { dataRoot, env, signal:new AbortController().signal, fetchImpl:async () => new Response("new") });
  `, JSON.stringify([target, context.dataRoot, context.env, spec])], {cwd:dashboardRoot, windowsHide:true, stdio:["ignore","ignore","pipe"]});
  let detail = "";
  child.stderr.on("data", chunk => { detail += chunk; });
  const result = await new Promise((resolve,reject) => { child.on("error",reject); child.on("close",resolve); });
  assert.equal(result, 41, detail);
  assert.equal(fs.existsSync(target), false);
  context.fetchImpl = async () => new Response(null, {status:503});
  await assert.rejects(installPinnedComponent("voicebox", spec, context), {code:"setup_download_failed"});
  assert.equal(managedPayloadRoot(context.dataRoot, payload, context.env), target);
  assert.equal(fs.readFileSync(path.join(target, name), "utf8"), "old");
  assert.equal(fs.readFileSync(path.join(target, "local", "notes"), "utf8"), "keep local data");
  assert.equal(fs.readdirSync(path.dirname(target)).some(name => name.startsWith(".breadboard-voicebox-download-")), false);
});

test("removal recovers an interrupted install first and a later offline install cannot resurrect it", async t => {
  const payload = "runtime-v2/toolchains/voicebox";
  const {target, context} = pinnedInstallFixture(t,payload,{"voicebox-server.exe":"old"});
  const journal = path.join(path.dirname(target),".breadboard-swap-voicebox");
  fs.mkdirSync(path.join(journal,"breadboard-directory-swap-v1"),{recursive:true});
  fs.renameSync(target,path.join(journal,"previous"));
  const options = {...context,appRoot:context.dataRoot,fetchImpl:async () => new Response(null,{status:503})};
  const request = {protocolVersion:1,operation:"voicebox",action:"remove"};
  assert.ok((await executeManagedSetup(request,options)).ok);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(fs.existsSync(target), false);
  await assert.rejects(executeManagedSetup({...request,action:"install"},options),{code:"setup_download_failed"});
  assert.equal(fs.existsSync(path.join(target,"voicebox-server.exe")), false);
});

test("an unrecognized recovery directory is preserved during install and removal", async t => {
  const payload = "runtime-v2/toolchains/voicebox";
  const {target, context} = pinnedInstallFixture(t,payload,{"voicebox-server.exe":"old"});
  const other = path.join(path.dirname(target),".breadboard-swap-voicebox","previous");
  fs.mkdirSync(other,{recursive:true});
  fs.writeFileSync(path.join(other,"user-document"),"keep me");
  for (const action of ["install","remove"]) {
    await assert.rejects(executeManagedSetup({protocolVersion:1,operation:"voicebox",action}, {
      ...context,appRoot:context.dataRoot, fetchImpl:()=>assert.fail("no download is needed"),
    }),/unrecognized files/);
    assert.equal(fs.readFileSync(path.join(other,"user-document"),"utf8"),"keep me");
    assert.equal(fs.readFileSync(path.join(target,"voicebox-server.exe"),"utf8"),"old");
    assert.equal(managedPayloadRoot(context.dataRoot,payload,context.env),target);
  }
});

function fixtureTar(files) {
  const parts = [];
  for (const [name, bytes] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    const data = Buffer.from(bytes);
    header.write(path.posix.basename(name));
    if (name.includes("/")) header.write(path.posix.dirname(name),345);
    header.write(data.length.toString(8).padStart(11,"0"),124);
    header.write("0",156);
    header.write("ustar",257);
    parts.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

test("archive installation verifies every staged Codex executable and can recover a lost marker offline", async t => {
  const payload = "runtime-v2/toolchains/codex";
  const names = ["codex.exe", "codex-code-mode-host.exe", "codex-command-runner.exe", "codex-windows-sandbox-setup.exe", "rg.exe"];
  const archive = gzipSync(fixtureTar(Object.fromEntries(names.map(name => [name, "new " + name]))));
  const spec = {displayName:"Codex", payload, files:names.map(name => pinnedFile(name,"new " + name)),
    archive:{...pinnedFile("release.tgz",archive), gzip:true, members:Object.fromEntries(names.map(name => [name,name]))}};
  const {target, context} = pinnedInstallFixture(t, payload, Object.fromEntries(names.map(name => [name, "old " + name])));
  context.fetchImpl = async () => new Response(archive);
  await assert.rejects(installPinnedComponent("codex", {...spec, files:[spec.files[0],pinnedFile(names[1],"bad")]},context),
    {code:"setup_checksum_mismatch"});
  for (const name of names) assert.equal(fs.readFileSync(path.join(target, name), "utf8"), "old " + name);
  await installPinnedComponent("codex", spec, context);
  for (const name of names) assert.equal(fs.readFileSync(path.join(target, name), "utf8"), "new " + name);
  const marker = path.join(target,".breadboard-codex-ready");
  fs.unlinkSync(marker);
  context.fetchImpl = () => { throw Error("Unexpected network request"); };
  await installPinnedComponent("codex", spec, context);
  assert.ok(fs.statSync(marker).isFile());
  assert.equal(fs.readFileSync(path.join(target, "local", "notes"), "utf8"), "keep local data");
});

test("reference frame repair detects a same-size corrupt file and keeps user images during later offline checks", async t => {
  const operation = "resource2skill-frames";
  const payload = "runtime-v2/toolchains/" + operation;
  const markerName = ".breadboard-resource2skill-frames-ready";
  const names = ["skills_library/blender/animation/basic_looping_transform_animation_bf599794/frame_00_stage_20pct.jpg",
    "skills_library/middle.jpg","skills_library/web/typography/responsive_art_direction_resolution_swit_cecc4118/thumbnail.jpg"];
  const files = Object.fromEntries(names.map(name => [name, "jpg " + name]));
  const tree = createHash("sha256");
  for (const name of names) tree.update(name + "\0" + createHash("sha256").update(files[name]).digest("hex") + "\n");
  const archive = fixtureTar(files);
  const spec = {displayName:"Frames", payload, files:[], archive:{...pinnedFile("frames.tar",archive),prefix:"skills_library/",
    frameCount:names.length,frameTreeSha256:tree.digest("hex")}};
  const {target, context} = pinnedInstallFixture(t, payload, {...files,[markerName]:new Date().toISOString()});
  context.fetchImpl = () => { throw Error("Intact frame set requested a download"); };
  await installPinnedComponent(operation,spec,context);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target,markerName))),names);
  fs.writeFileSync(path.join(target,"skills_library/local-only.jpg"), "user image");
  await installPinnedComponent(operation,spec,context);
  fs.writeFileSync(path.join(target,names[1]), "x".repeat(files[names[1]].length));
  let downloads = 0;
  context.fetchImpl = () => { downloads++; return new Response(archive); };
  await installPinnedComponent(operation,spec,context);
  await installPinnedComponent(operation,spec,context);
  assert.equal(downloads,1);
  assert.equal(fs.readFileSync(path.join(target,names[1]),"utf8"), files[names[1]]);
  assert.equal(fs.readFileSync(path.join(target,"skills_library/local-only.jpg"),"utf8"), "user image");
});

for (const [operation,action] of [["voicebox","install"],["audio-analyzer","download"]]) test(`cancelling ${operation} after headers stops its download and cleans the partial file`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voicebox-stop-download-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const stop = new AbortController();
  let closed = false;
  let fallback;
  try {
    await assert.rejects(executeManagedSetup({protocolVersion:1, operation, action}, {
      dataRoot:root, appRoot:root, env:{}, signal:stop.signal,
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          setImmediate(() => stop.abort());
          fallback = setTimeout(() => controller.close(), 500);
        },
        cancel() { closed = true; clearTimeout(fallback); },
      })),
    }), {name:"AbortError"});
  } finally { clearTimeout(fallback); }
  assert.ok(closed);
  if (operation === "voicebox") assert.deepEqual(fs.readdirSync(path.join(root, "runtime-v2/toolchains/voicebox")), []);
  else assert.deepEqual(fs.readdirSync(root), []);
});

test("a removal cancelled before it starts preserves the whole installation", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voicebox-cancel-remove-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const installed = path.join(root, "runtime-v2/toolchains/voicebox/voicebox-server.exe");
  fs.mkdirSync(path.dirname(installed), {recursive:true});
  fs.writeFileSync(installed, "existing bytes");
  await assert.rejects(executeManagedSetup({protocolVersion:1, operation:"voicebox", action:"remove"}, {
    dataRoot:root, appRoot:root, env:{BREADBOARD_MANAGED_SETUP_EXCLUSION:"3"}, signal:AbortSignal.abort(),
  }), {name:"AbortError"});
  assert.equal(fs.readFileSync(installed, "utf8"), "existing bytes");
});

for (const splitStorage of [false, true]) test(`Google image search builds and checks ${splitStorage ? "separate" : "shared"} dependency storage`, async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-google-setup-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-google-setup-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "mcp-google-images-search");
  const bulkRoot = splitStorage ? fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-google-bulk-")) : dataRoot;
  const storageEnv = splitStorage ? { BREADBOARD_BULK_DATA_DIR: bulkRoot } : {};
  if (splitStorage) t.after(() => fs.rmSync(bulkRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(source, "src"), { recursive: true });
  fs.writeFileSync(path.join(source, "package.json"), '{"scripts":{"build:tsc":"tsc"}}\n');
  fs.writeFileSync(path.join(source, "package-lock.json"), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(source, "tsconfig.json"), "{}\n");
  fs.writeFileSync(path.join(source, "src", "index.ts"), "export {};\n");
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    return fakeChild("", npmArguments(args)[0] === "run"
      ? () => fs.writeFileSync(path.join(options.cwd, "src", "index.js"), "export {};\n")
      : undefined);
  };
  const request = { protocolVersion: 1, operation: "google-images", action: "install" };
  const result = await executeManagedSetup(request, {
    dataRoot,
    appRoot,
    env: {
      PATH: process.env.PATH,
      BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
      GOOGLE_API_KEY: "provider-secret",
      ...storageEnv,
    },
    signal: new AbortController().signal,
    spawnImpl,
  });
  assert.equal(result.ok, true);
  const runtimeRoot = path.join(bulkRoot, "runtime-v2", "toolchains", "google-images");
  assert.equal(fs.existsSync(path.join(runtimeRoot, "src", "index.js")), true);
  assert.equal(fs.existsSync(path.join(runtimeRoot, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(source, "src", "index.js")), false);
  assert.equal(launches.length, 2);
  assert.deepEqual(npmArguments(launches[0].args), [
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.ok(launch.options.cwd.startsWith(path.join(bulkRoot, "runtime-v2", "toolchains")));
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
    assert.equal(launch.options.env.GOOGLE_API_KEY, undefined);
  }
  const check = await executeManagedSetup(
    { ...request, action: "check" },
    {
      dataRoot,
      appRoot,
      signal: new AbortController().signal,
      spawnImpl: () => { throw new Error("check must not spawn"); },
      env: storageEnv,
    },
  );
  assert.equal(check.ok, true);
  if (splitStorage) {
    const marker = path.join(runtimeRoot, ".breadboard-bulk-ready.json");
    const receipt = fs.readFileSync(marker, "utf8");
    const failed = await executeManagedSetup(request, {
      dataRoot, appRoot, env: storageEnv, signal: new AbortController().signal, spawnImpl: () => fakeChild(""),
    });
    assert.equal(failed.ok, false);
    assert.equal(fs.readFileSync(marker, "utf8"), receipt);
    assert.equal(fs.existsSync(path.join(dataRoot, "runtime-v2", "toolchains", "google-images")), false);
  }
});

test("Bolt Slides installs locked dependencies into a Runtime toolchain", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-bolt-slides-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-bolt-slides-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "bolt-slides");
  for (const relative of [
    ["index.html"],
    ["src", "deck", "Deck.tsx"],
    ["src", "styles", "tokens.css"],
  ]) {
    const target = path.join(source, ...relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "fixture\n");
  }
  fs.writeFileSync(path.join(source, "package.json"), '{"name":"bolt-slides"}\n');
  fs.writeFileSync(path.join(source, "package-lock.json"), '{"lockfileVersion":3}\n');
  const packages = ["vite", "react", "react-dom", "framer-motion", "@vitejs/plugin-react"];
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const installing = npmArguments(args)[0] === "ci";
    return fakeChild(installing ? "" : "6.0.0\n", installing
      ? () => {
          for (const name of packages) {
            const manifest = path.join(options.cwd, "node_modules", ...name.split("/"), "package.json");
            fs.mkdirSync(path.dirname(manifest), { recursive: true });
            fs.writeFileSync(manifest, "{}\n");
          }
          const vite = path.join(options.cwd, "node_modules", "vite", "bin", "vite.js");
          fs.mkdirSync(path.dirname(vite), { recursive: true });
          fs.writeFileSync(vite, "export {};\n");
        }
      : undefined);
  };
  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "bolt-slides", action: "install-dependencies" },
    {
      dataRoot,
      appRoot,
      env: { PATH: process.env.PATH, OPENAI_API_KEY: "provider-secret" },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  const toolchain = path.join(dataRoot, "runtime-v2", "toolchains", "bolt-slides");
  assert.equal(fs.existsSync(path.join(toolchain, "node_modules", "vite", "bin", "vite.js")), true);
  assert.equal(fs.existsSync(path.join(source, "node_modules")), false);
  assert.deepEqual(npmArguments(launches[0].args).slice(0, 3), ["ci", "--no-audit", "--no-fund"]);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
    assert.ok(launch.options.cwd.startsWith(dataRoot));
  }
});

test("simultaneous first HyperFrames installs reuse the published CLI", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-hyperframes-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "data");
  const appRoot = path.join(root, "app");
  const source = path.join(appRoot, "hyperframes");
  fs.mkdirSync(dataRoot);
  fs.mkdirSync(path.join(source, "skills", "hyperframes"), { recursive: true });
  fs.mkdirSync(path.join(source, "packages", "cli"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "hyperframes", "SKILL.md"), "# fixture");
  fs.writeFileSync(path.join(source, "packages", "cli", "package.json"), '{"version":"0.7.94"}');
  let installs = 0;
  const entry = (prefix) => path.join(prefix, "node_modules", "hyperframes", "bin", "hyperframes.mjs");
  const context = {
    dataRoot, appRoot, env: {}, signal: new AbortController().signal,
    spawnImpl: (_command, args, options) => {
      if (!args.includes("install")) return fakeChild("0.7.94\n");
      const install = ++installs;
      return fakeChild("", () => {
        fs.mkdirSync(path.dirname(entry(options.cwd)), { recursive: true });
        fs.writeFileSync(entry(options.cwd), `// install ${install}`);
      });
    },
  };
  const request = { protocolVersion: 1, operation: "hyperframes", action: "install-cli" };
  let winner;
  const results = await Promise.all([0, 1].map(async () => {
    const result = await executeManagedSetup(request, context);
    winner ??= fs.readFileSync(entry(path.join(dataRoot, "hyperframes-cli")), "utf8");
    return result;
  }));
  assert.ok(results.every((result) => result.ok));
  assert.equal(fs.readFileSync(entry(path.join(dataRoot, "hyperframes-cli")), "utf8"), winner);
  assert.deepEqual(fs.readdirSync(dataRoot), ["hyperframes-cli"]);
});

test("HyperFrames resolves a durable browser before entering a private run home", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-hyperframes-browser-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const browser = path.join(dataRoot, "hyperframes-browser", "chrome.exe");
  const launches = [];
  const options = {
    dataRoot,
    env: { OPENAI_API_KEY: "secret", USERPROFILE: "personal-home", HYPERFRAMES_BROWSER_PATH: "system-edge" },
    signal: new AbortController().signal,
    spawnImpl: (command, args, options) => {
      launches.push({ command, args, options });
      return fakeChild(args.at(-1) === "path" ? `${browser}\n` : "ready", () => {
        fs.writeFileSync(browser, "fixture");
      });
    },
  };
  const launcher = { command: process.execPath, baseArgs: ["pinned-cli.mjs"] };
  assert.equal(await prepareHyperframesBrowser(launcher, options), fs.realpathSync.native(browser));
  assert.equal(await prepareHyperframesBrowser(launcher, options), fs.realpathSync.native(browser));
  assert.deepEqual(launches.map((launch) => launch.args), [
    ["pinned-cli.mjs", "browser", "ensure"], ["pinned-cli.mjs", "browser", "path"],
    ["pinned-cli.mjs", "browser", "ensure"], ["pinned-cli.mjs", "browser", "path"],
  ]);
  for (const { options } of launches) {
    assert.equal(options.env.HOME, path.join(dataRoot, "hyperframes-browser"));
    assert.equal(options.env.USERPROFILE, options.env.HOME);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.env.HYPERFRAMES_BROWSER_PATH, undefined);
    assert.equal(options.detached, false);
  }
  await assert.rejects(prepareHyperframesBrowser(launcher, {
    ...options,
    signal: AbortSignal.abort(),
    spawnImpl: () => assert.fail("must not start browser setup after cancellation"),
  }), { name: "AbortError" });
});

test("Wardrobe stages its source and dependencies without mutating the clone", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-wardrobe-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-wardrobe-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "wardrobe");
  for (const relative of [
    ["index.html"],
    ["vite.config.mjs"],
    ["scripts", "import-job-api.mjs"],
    ["src", "main.jsx"],
    ["public", "fixture.txt"],
  ]) {
    const target = path.join(source, ...relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "fixture\n");
  }
  fs.writeFileSync(path.join(source, "package.json"), '{"name":"wardrobe"}\n');
  fs.writeFileSync(path.join(source, "package-lock.json"), '{"lockfileVersion":3}\n');
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const installing = npmArguments(args)[0] === "ci";
    return fakeChild(installing ? "" : "6.4.3\n", installing
      ? () => {
          const vite = path.join(options.cwd, "node_modules", "vite", "bin", "vite.js");
          const sharp = path.join(options.cwd, "node_modules", "sharp", "package.json");
          fs.mkdirSync(path.dirname(vite), { recursive: true });
          fs.mkdirSync(path.dirname(sharp), { recursive: true });
          fs.writeFileSync(vite, "export {};\n");
          fs.writeFileSync(sharp, "{}\n");
        }
      : undefined);
  };
  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "wardrobe", action: "install" },
    {
      dataRoot,
      appRoot,
      env: {
        PATH: process.env.PATH,
        BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
      },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  const runtime = path.join(dataRoot, "runtime-v2", "toolchains", "wardrobe");
  assert.equal(fs.existsSync(path.join(runtime, "scripts", "import-job-api.mjs")), true);
  assert.equal(fs.existsSync(path.join(runtime, "node_modules", "sharp", "package.json")), true);
  assert.equal(fs.existsSync(path.join(source, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(source, "data")), false);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
    assert.ok(launch.options.cwd.startsWith(dataRoot));
  }
});

test("Career Ops keeps dependencies, browser files, and candidate state in Runtime data", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-career-ops-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-career-ops-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "career-ops");
  const fixtures = new Map([
    ["doctor.mjs", "export {};\n"],
    ["package.json", '{"name":"career-ops"}\n'],
    ["package-lock.json", '{"lockfileVersion":3}\n'],
    [".agents/skills/career-ops/SKILL.md", "# fixture\n"],
    ["config/profile.example.yml", "name: example\n"],
    ["modes/_profile.template.md", "profile template\n"],
    ["modes/_custom.template.md", "custom template\n"],
    ["modes/_brief.template.md", "brief template\n"],
    ["examples/cv-example.md", "example cv\n"],
    ["templates/portals.example.yml", "portals: []\n"],
  ]);
  for (const [relative, content] of fixtures) {
    const target = path.join(source, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const installing = npmArguments(args)[0] === "ci";
    const browserInstall = args.at(-2) === "install" && args.at(-1) === "chromium";
    return fakeChild("", () => {
      if (installing) {
        const yaml = path.join(options.cwd, "node_modules", "js-yaml", "package.json");
        const playwright = path.join(options.cwd, "node_modules", "playwright", "cli.js");
        fs.mkdirSync(path.dirname(yaml), { recursive: true });
        fs.mkdirSync(path.dirname(playwright), { recursive: true });
        fs.writeFileSync(yaml, "{}\n");
        fs.writeFileSync(playwright, "export {};\n");
      }
      if (browserInstall) {
        fs.mkdirSync(
          path.join(options.env.PLAYWRIGHT_BROWSERS_PATH, "chromium-fixture"),
          { recursive: true },
        );
      }
    });
  };
  const context = {
    dataRoot,
    appRoot,
    env: { PATH: process.env.PATH, OPENAI_API_KEY: "provider-secret" },
    signal: new AbortController().signal,
    spawnImpl,
  };
  const installed = await executeManagedSetup(
    { protocolVersion: 1, operation: "career-ops", action: "install" },
    context,
  );
  assert.equal(installed.ok, true);
  const runtime = path.join(dataRoot, "runtime-v2", "toolchains", "career-ops");
  assert.equal(fs.existsSync(path.join(runtime, "node_modules", "js-yaml", "package.json")), true);
  assert.equal(fs.existsSync(path.join(source, "node_modules")), false);
  const scaffolded = await executeManagedSetup(
    { protocolVersion: 1, operation: "career-ops", action: "scaffold" },
    { ...context, spawnImpl: () => { throw new Error("scaffold must not spawn"); } },
  );
  assert.equal(scaffolded.ok, true);
  const cv = path.join(runtime, "cv.md");
  assert.equal(fs.readFileSync(cv, "utf8"), "example cv\n");
  fs.writeFileSync(cv, "my durable cv\n");
  const reinstalled = await executeManagedSetup(
    { protocolVersion: 1, operation: "career-ops", action: "install" },
    context,
  );
  assert.equal(reinstalled.ok, true);
  assert.equal(fs.readFileSync(cv, "utf8"), "my durable cv\n");
  const browsers = await executeManagedSetup(
    { protocolVersion: 1, operation: "career-ops", action: "browsers" },
    context,
  );
  assert.equal(browsers.ok, true);
  assert.equal(
    fs.existsSync(path.join(dataRoot, "runtime-v2", "toolchains", "career-ops-browsers", "chromium-fixture")),
    true,
  );
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
  }
});

test("a failed optional Python repair withdraws readiness until verified imports recover", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-optional-repair-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appRoot = path.join(root, "app");
  const dataRoot = path.join(root, "data");
  const source = path.join(appRoot, "cad-service");
  const venv = path.join(dataRoot, "runtime-v2", "services", "cad", ".venv");
  const python = path.join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const ready = path.join(venv, ".breadboard-cad-ready");
  const uv = path.join(root, process.platform === "win32" ? "uv.exe" : "uv");
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(path.join(source, "pylock.packaged.toml"), "# fixture");
  fs.writeFileSync(python, "fixture");
  fs.writeFileSync(uv, "fixture", { mode: 0o755 });
  fs.writeFileSync(ready, "previously ready");
  const repair = (verified, pathValue = root) => executeManagedSetup(
    { protocolVersion: 1, operation: "cad", action: "install" },
    { dataRoot, appRoot, env: { PATH: pathValue }, signal: new AbortController().signal,
      spawnImpl: () => fakeChild(verified ? "ok" : "") },
  );
  assert.equal((await repair(false)).ok, false);
  assert.equal(fs.existsSync(ready), false);
  assert.equal((await repair(true)).ok, true);
  assert.equal(fs.statSync(ready).isFile(), true);
  assert.equal((await repair(true, "")).ok, true);
  await assert.rejects(repair(false, ""), { code: "setup_uv_missing" });
  assert.equal(fs.existsSync(ready), false);
});

for (const splitStorage of [false, true]) test(`ComfyUI install and repair with ${splitStorage ? "separate" : "shared"} dependency storage`, async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-comfyui-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-comfyui-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));

  const bulkRoot = splitStorage ? fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-comfyui-bulk-")) : dataRoot;
  const storageEnv = splitStorage ? { BREADBOARD_BULK_DATA_DIR: bulkRoot } : {};
  if (splitStorage) t.after(() => fs.rmSync(bulkRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "comfyui");
  const fixtures = new Map([
    ["main.py", "# fixed staged entry\n"],
    ["requirements.txt", "aiohttp==3.12.0\n"],
    ["folder_paths.py", "# fixed folder paths\n"],
    ["server.py", "# fixed server\n"],
    ["comfy/__init__.py", "# fixed package\n"],
    ["comfy/ldm/models/autoencoder.py", "# required Python model implementation\n"],
    ["comfy/ldm/models/__pycache__/stale.pyc", "must not be staged\n"],
    ["models/checkpoints/source-only.safetensors", "must not be staged\n"],
    ["output/source-only.png", "must not be staged\n"],
    ["tests/test_source.py", "must not be staged\n"],
  ]);
  for (const [relative, content] of fixtures) {
    const target = path.join(source, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const untrusted = path.join(appRoot, "untrusted-comfyui");
  fs.mkdirSync(untrusted);
  fs.writeFileSync(path.join(untrusted, "main.py"), "# untrusted\n");

  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const uv = path.join(tools, process.platform === "win32" ? "uv.EXE" : "uv");
  fs.writeFileSync(uv, "fixture");
  const runtime = path.join(bulkRoot, "runtime-v2", "toolchains", "comfyui");
  const venv = path.join(bulkRoot, "runtime-v2", "services", "comfyui", ".venv");
  const statusPath = path.join(dataRoot, "runtime-v2", "services", "comfyui", "startup-status.json");
  const oldSource = path.join(dataRoot, "runtime-v2", "toolchains", "comfyui", "main.py");
  if (splitStorage) {
    fs.mkdirSync(path.dirname(oldSource), { recursive: true });
    fs.writeFileSync(oldSource, "previously installed");
  }
  const python = process.platform === "win32"
    ? path.join(venv, "Scripts", "python.exe")
    : path.join(venv, "bin", "python");
  const launches = [];
  let verifyImports = true;
  let progressFailure;
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const creating = command === uv && args[0] === "venv";
    const verifying = command === python && args.includes("--quick-test-for-ci");
    const torch = command === python && args.includes("torch==2.11.0") && !args.includes("-r");
    if (verifying) {
      const progress = JSON.parse(fs.readFileSync(statusPath, "utf8"));
      assert.equal(progress.phase, "verifying");
      assert.equal(progress.totalSteps, 5);
      assert.equal(progress.detail, null);
      assert.ok(args.includes(path.join(runtime, "main.py")) && args.includes("--cpu"));
      assert.ok(args.includes("--disable-all-custom-nodes") && args.includes("--disable-api-nodes"));
      assert.ok(args.includes("sqlite:///:memory:"));
      const scratch = args[args.indexOf("--base-directory") + 1];
      assert.equal(path.dirname(scratch), path.dirname(statusPath));
      assert.ok(fs.statSync(scratch).isDirectory());
    }
    const child = fakeChild(
      verifying
        ? (verifyImports ? "ok\n" : "missing dependency\n")
        : torch
          ? "Downloading torch-2.6.0%2Bcpu-cp312.whl\nProgress 10 of 20\n"
          : "",
      creating
        ? () => {
            fs.mkdirSync(path.dirname(python), { recursive: true });
            fs.writeFileSync(python, "fixture python");
          }
        : torch ? () => {
            fs.renameSync(statusPath, statusPath + ".original");
            fs.mkdirSync(statusPath);
            try {
              child.stdout.write("Downloading a-package.whl\n");
            } catch (error) {
              progressFailure = error;
            } finally {
              fs.rmdirSync(statusPath);
              fs.renameSync(statusPath + ".original", statusPath);
            }
          } : undefined,
      verifying && !verifyImports ? 1 : 0,
    );
    return child;
  };

  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "comfyui", action: "install" },
    {
      dataRoot,
      appRoot,
      env: {
        PATH: tools,
        PATHEXT: ".EXE",
        COMFYUI_ROOT: untrusted,
        ...storageEnv,
        OPENAI_API_KEY: "provider-secret",
        BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
      },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  if (splitStorage) {
    assert.equal(fs.readFileSync(oldSource, "utf8"), "previously installed");
    assert.equal(fs.existsSync(path.join(path.dirname(venv), "startup-status.json")), false);
    for (const payload of [runtime, venv]) assert.ok(fs.existsSync(path.join(payload, ".breadboard-bulk-ready.json")));
    assert.equal(launches[0].options.env.PIP_CACHE_DIR, path.join(bulkRoot, "runtime-v2", "toolchains", "cache", "pip"));
  }
  assert.equal(fs.readFileSync(path.join(runtime, "main.py"), "utf8"), "# fixed staged entry\n");
  assert.equal(fs.readFileSync(path.join(runtime, "comfy/ldm/models/autoencoder.py"), "utf8"), "# required Python model implementation\n");
  assert.equal(fs.existsSync(path.join(runtime, "comfy/ldm/models/__pycache__")), false);
  assert.equal(fs.existsSync(path.join(runtime, "models")), false);
  assert.equal(fs.existsSync(path.join(runtime, "output")), false);
  assert.equal(fs.existsSync(path.join(runtime, "tests")), false);
  assert.equal(fs.existsSync(path.join(source, ".venv")), false);
  assert.equal(fs.existsSync(path.join(source, ".breadboard-comfyui-ready")), false);
  assert.equal(fs.existsSync(path.join(venv, ".breadboard-comfyui-ready")), true);
  for (const name of ["custom_nodes", "input", "models", "output", "temp", "user"]) {
    assert.equal(fs.existsSync(path.join(dataRoot, "comfyui", name)), true, name);
  }
  const status = JSON.parse(fs.readFileSync(
    statusPath,
    "utf8",
  ));
  assert.equal(status.phase, "installed");
  assert.equal(status.pid, process.pid);
  assert.equal(launches.length, 5);
  assert.deepEqual(launches[0].args, ["venv", "--seed", "--python", "3.12", venv]);
  const torchInstall = launches.find((launch) => launch.args.includes("torch==2.11.0") && !launch.args.includes("-r"));
  const dependencyInstall = launches.find((launch) => launch.args.includes("-r"));
  assert.ok(torchInstall);
  assert.ok(torchInstall.args.includes("torchvision==0.26.0") && torchInstall.args.includes("torchaudio==2.11.0"));
  if (process.platform !== "darwin") assert.ok(torchInstall.args.includes("https://download.pytorch.org/whl/cpu"));
  assert.ok(dependencyInstall);
  assert.equal(dependencyInstall.command, uv);
  assert.deepEqual(dependencyInstall.args.slice(0, 4), ["pip", "install", "--python", python]);
  assert.ok(torchInstall.args.includes("--no-compile"));
  assert.equal(dependencyInstall.args.at(-1), path.join(runtime, "requirements.txt"));
  for (const launch of launches) {
    assert.equal(launch.options.env.TORCHINDUCTOR_CACHE_DIR, path.join(bulkRoot, "runtime-v2/toolchains/cache/comfyui-torchinductor"));
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.cwd, runtime);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
  }
  verifyImports = false;
  const repair = () => executeManagedSetup({ protocolVersion: 1, operation: "comfyui", action: "install" }, {
    dataRoot, appRoot, env: { PATH: tools, PATHEXT: ".EXE", ...storageEnv }, signal: new AbortController().signal, spawnImpl,
  });
  assert.equal((await repair()).ok, false);
  assert.equal(fs.existsSync(path.join(venv, ".breadboard-comfyui-ready")), false);
  if (splitStorage) for (const payload of [runtime, venv]) assert.equal(fs.existsSync(path.join(payload, ".breadboard-bulk-ready.json")), false);
  verifyImports = true;
  const beforeRetry = launches.length;
  assert.equal((await repair()).ok, true);
  assert.equal(launches.length, beforeRetry + 1, "an intact environment recovers a missing marker without reinstalling its wheels");
  assert.deepEqual(fs.readdirSync(path.dirname(statusPath)).filter(name => name.startsWith(".verify-")), []);
  assert.equal(fs.statSync(path.join(venv, ".breadboard-comfyui-ready")).isFile(), true);
  assert.ifError(progressFailure);
});

test("Claude account status and logout use only the fixed CLI with its credential-owning home", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-claude-account-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-claude-account-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const appData = path.join(dataRoot, "fixture-appdata");
  const command = path.join(
    appData,
    "SPB_Data",
    ".local",
    "bin",
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, "fixture executable");
  const launches = [];
  const spawnImpl = (executable, args, options) => {
    launches.push({ executable, args, options });
    return fakeChild(
      args.includes("status")
        ? '{"loggedIn":true,"authMethod":"oauth","email":"person@example.com","subscriptionType":"max"}\n'
        : "Signed out\n",
    );
  };
  const context = {
    dataRoot,
    appRoot,
    env: {
      APPDATA: appData,
      USERPROFILE: dataRoot,
      PATH: "",
      OPENAI_API_KEY: "provider-secret",
      BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
    },
    signal: new AbortController().signal,
    spawnImpl,
  };
  const status = await executeManagedSetup(
    { protocolVersion: 1, operation: "claude-code", action: "status" },
    context,
  );
  assert.equal(status.ok, true);
  assert.deepEqual(JSON.parse(status.detail), {
    installed: true,
    loggedIn: true,
    authMethod: "oauth",
    email: "person@example.com",
    subscriptionType: "max",
    error: null,
  });
  const logout = await executeManagedSetup(
    { protocolVersion: 1, operation: "claude-code", action: "logout" },
    context,
  );
  assert.equal(logout.ok, true);
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[0].args, ["auth", "status", "--json"]);
  assert.deepEqual(launches[1].args, ["auth", "logout"]);
  for (const launch of launches) {
    assert.equal(launch.executable, fs.realpathSync.native(command));
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.cwd, dataRoot);
    assert.equal(launch.options.env.APPDATA, appData);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
  }
});

test("Accounts detects an existing Claude login under HOME when USERPROFILE differs", async t => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-existing-claude-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const home = path.join(dataRoot, "home");
  const command = path.join(home, ".local", "bin", "claude.exe");
  const profiles = () => executeManagedSetup({
    protocolVersion: 1, operation: "claude-code", action: "profiles",
  }, {
    dataRoot, appRoot: dataRoot, platform: "win32", signal: new AbortController().signal,
    env: { HOME: home, USERPROFILE: path.join(dataRoot, "profile"), PATH: "" },
    spawnImpl(executable, args) {
      assert.equal(executable, fs.realpathSync.native(command));
      assert.deepEqual(args, ["auth", "status", "--json"]);
      return fakeChild(JSON.stringify({ loggedIn: true, email: "existing@example.test" }));
    },
  });
  assert.equal(JSON.parse((await profiles()).detail).installed, false);
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, "fixture");
  const status = JSON.parse((await profiles()).detail);
  assert.equal(status.installed, true);
  assert.equal(status.loggedIn, true);
  assert.deepEqual(status.accounts.map(row => [row.id, row.email]), [["default", "existing@example.test"]]);
});

test("Claude usage recovery makes one bounded Haiku call with no tools, project context, or saved session", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-claude-wake-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const command = path.join(dataRoot, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(command, "fixture");
  const launches = [];
  let reply = { type: "result", subtype: "success", is_error: false, result: "OK" };
  const run = () => executeManagedSetup(
    { protocolVersion: 1, operation: "claude-code", action: "refresh-usage" },
    {
      dataRoot, appRoot: dataRoot, signal: new AbortController().signal,
      env: { CLAUDE_CLI_PATH: command, CLAUDE_CONFIG_DIR: dataRoot, ANTHROPIC_API_KEY: "private-key", ANTHROPIC_DEFAULT_HAIKU_MODEL: "opus", BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "private-token" },
      spawnImpl: (executable, args, options) => {
        launches.push({ executable, args, options });
        return fakeChild(JSON.stringify(reply));
      },
    },
  );
  assert.equal((await run()).ok, true);
  assert.equal(launches.length, 1);
  const { args, options } = launches[0];
  assert.equal(args[args.indexOf("--model") + 1], "haiku");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--max-turns") + 1], "1");
  assert.equal(args[args.indexOf("--max-budget-usd") + 1], "0.01");
  assert.ok(args.includes("--safe-mode") && args.includes("--no-session-persistence"));
  assert.equal(args.at(-1), "Reply OK.");
  assert.equal(options.env.CLAUDE_CONFIG_DIR, dataRoot);
  assert.equal(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "8");
  assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
  assert.equal(options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
  assert.equal(options.windowsHide, true);
  reply = { type: "result", subtype: "error_max_budget_usd", is_error: false, result: "private diagnostic" };
  const failed = await run();
  assert.equal(failed.ok, false, "exit zero with an exhausted budget is not a successful wake-up");
  assert.equal(failed.detail, "");
});

test("Resource2Skill installs Python and Chromium only under Runtime service data", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-resource2skill-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-resource2skill-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "Resource2Skill");
  fs.mkdirSync(path.join(source, "core"), { recursive: true });
  fs.mkdirSync(path.join(appRoot, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(source, "cli.py"), "# fixture\n");
  fs.writeFileSync(path.join(source, "core", "agent_executor.py"), "# fixture\n");
  fs.writeFileSync(path.join(source, "requirements.txt"), "mcp==1.0.0\n");
  fs.writeFileSync(path.join(appRoot, "scripts", "resource2skill-bridge.py"), "# fixture\n");
  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const uv = path.join(tools, process.platform === "win32" ? "uv.EXE" : "uv");
  fs.writeFileSync(uv, "fixture");
  const venv = path.join(dataRoot, "runtime-v2", "services", "resource2skill", ".venv");
  const python = process.platform === "win32"
    ? path.join(venv, "Scripts", "python.exe")
    : path.join(venv, "bin", "python");
  const browserRoot = path.join(
    dataRoot,
    "runtime-v2",
    "services",
    "resource2skill",
    "browsers",
  );
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const creating = args[0] === "venv";
    const browserInstall = args.at(-2) === "install" && args.at(-1) === "chromium";
    const checking = command === python && args.includes("--check");
    return fakeChild(
      checking ? '{"event":"check.completed","python":"3.11.9"}\n' : "",
      () => {
        if (creating) {
          fs.mkdirSync(path.dirname(python), { recursive: true });
          fs.writeFileSync(python, "fixture python");
        }
        if (browserInstall) {
          fs.mkdirSync(path.join(options.env.PLAYWRIGHT_BROWSERS_PATH, "chromium-fixture"), {
            recursive: true,
          });
        }
      },
    );
  };
  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "resource2skill", action: "install-web" },
    {
      dataRoot,
      appRoot,
      env: {
        PATH: tools,
        PATHEXT: ".EXE",
        OPENAI_API_KEY: "provider-secret",
        BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
      },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(python), true);
  assert.equal(fs.existsSync(path.join(venv, "breadboard-runtime.json")), true);
  assert.equal(fs.existsSync(path.join(browserRoot, "chromium-fixture")), true);
  assert.equal(fs.existsSync(path.join(source, ".venv")), false);
  assert.equal(fs.existsSync(path.join(source, "browsers")), false);
  assert.equal(launches.length, 4);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
  }
  const checkLaunch = launches.at(-1);
  assert.equal(checkLaunch.options.env.PLAYWRIGHT_BROWSERS_PATH, browserRoot);
  assert.equal(checkLaunch.options.cwd, source);
});

test("OpenMontage stages its runtime, Python, and Remotion under Runtime data", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-openmontage-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-openmontage-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "OpenMontage");
  const fixtures = new Map([
    ["AGENT_GUIDE.md", "# fixture\n"],
    ["pipeline_defs/direct-animation.yaml", "name: direct-animation\nversion: '1.0'\nstages: []\n"],
    ["skills/pipelines/direct-animation/idea-director.md", "# supplied brief\n"],
    ["skills/pipelines/direct-animation/compose-director.md", "# render and review\n"],
    ["requirements.txt", "pyyaml>=6\n"],
    ["tools/tool_registry.py", "# fixture\n"],
    ["tools/base_tool.py", "# original command launcher\n"],
    ["remotion-composer/package.json", '{"name":"openmontage-remotion"}\n'],
    ["remotion-composer/package-lock.json", '{"lockfileVersion":3}\n'],
    ["remotion-composer/src/index.tsx", "export {};\n"],
    [".env", "OPENAI_API_KEY=fixture\n"],
    ["node_modules/legacy/package.json", "{}\n"],
  ]);
  for (const [relative, content] of fixtures) {
    const target = path.join(source, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const uv = path.join(tools, process.platform === "win32" ? "uv.EXE" : "uv");
  fs.writeFileSync(uv, "fixture");
  const runtime = path.join(dataRoot, "runtime-v2", "toolchains", "openmontage");
  const venv = path.join(dataRoot, "runtime-v2", "services", "openmontage", ".venv");
  const python = process.platform === "win32"
    ? path.join(venv, "Scripts", "python.exe")
    : path.join(venv, "bin", "python");
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const creating = args[0] === "venv";
    const verifying = command === python;
    const npmInstall = npmArguments(args)[0] === "ci";
    return fakeChild(verifying ? "ok\n" : "", () => {
      if (creating) {
        fs.mkdirSync(path.dirname(python), { recursive: true });
        fs.writeFileSync(python, "fixture python");
      }
      if (npmInstall) {
        const manifest = path.join(options.cwd, "node_modules", "remotion", "package.json");
        fs.mkdirSync(path.dirname(manifest), { recursive: true });
        fs.writeFileSync(manifest, "{}\n");
      }
    });
  };
  const context = {
    dataRoot,
    appRoot,
    env: {
      PATH: tools,
      PATHEXT: ".EXE",
      OPENMONTAGE_ROOT: runtime,
      OPENAI_API_KEY: "provider-secret",
    },
    signal: new AbortController().signal,
    spawnImpl,
  };
  const dependencies = await executeManagedSetup(
    { protocolVersion: 1, operation: "openmontage", action: "install-dependencies" },
    context,
  );
  assert.equal(dependencies.ok, true);
  assert.equal(fs.existsSync(path.join(runtime, "tools", "tool_registry.py")), true);
  assert.equal(fs.existsSync(path.join(runtime, "node_modules")), false);
  assert.equal(fs.existsSync(python), true);
  assert.equal(fs.existsSync(path.join(source, ".venv")), false);
  fs.writeFileSync(path.join(source, "pipeline_defs/direct-animation.yaml"), "updated pipeline\n");
  fs.writeFileSync(path.join(source, "tools/base_tool.py"), "# repaired command launcher\n");
  fs.writeFileSync(path.join(runtime, ".env"), "OWNED_USER_SETTING=preserved\n");
  const remotion = await executeManagedSetup(
    { protocolVersion: 1, operation: "openmontage", action: "install-remotion" },
    context,
  );
  assert.equal(remotion.ok, true);
  assert.equal(fs.readFileSync(path.join(runtime, "pipeline_defs/direct-animation.yaml"), "utf8"), "updated pipeline\n");
  assert.equal(fs.readFileSync(path.join(runtime, "tools/base_tool.py"), "utf8"), "# repaired command launcher\n");
  assert.equal(fs.readFileSync(path.join(runtime, ".env"), "utf8"), "OWNED_USER_SETTING=preserved\n");
  assert.equal(
    fs.existsSync(path.join(runtime, "remotion-composer", "node_modules", "remotion", "package.json")),
    true,
  );
  assert.equal(fs.existsSync(path.join(source, "remotion-composer", "node_modules")), false);
  const npmLaunch = launches.at(-1);
  assert.deepEqual(npmArguments(npmLaunch.args).slice(0, 3), ["ci", "--no-audit", "--no-fund"]);
  assert.equal(npmLaunch.options.cwd, path.join(runtime, "remotion-composer"));
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
  }
});

test("MoneyPrinter stages writable config and storage under Runtime data", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-money-printer-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-money-printer-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "MoneyPrinterTurbo");
  const fixtures = new Map([
    ["app/asgi.py", "# fixture\n"],
    ["app/services/task.py", "# fixture\n"],
    ["config.example.toml", "[app]\n"],
    ["config.toml", "[app]\noneapi_api_key = \"user-value\"\n"],
    ["requirements.txt", "uvicorn>=0.32\n"],
    ["pyproject.toml", '[project]\nname = "moneyprinterturbo"\n'],
    ["uv.lock", "version = 1\n"],
    ["storage/local_videos/fixture.mp4", "fixture video\n"],
    [".venv/legacy.txt", "legacy\n"],
  ]);
  for (const [relative, content] of fixtures) {
    const target = path.join(source, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const uv = path.join(tools, process.platform === "win32" ? "uv.EXE" : "uv");
  fs.writeFileSync(uv, "fixture");
  const runtime = path.join(dataRoot, "runtime-v2", "toolchains", "money-printer");
  const venv = path.join(dataRoot, "runtime-v2", "services", "money-printer", ".venv");
  const python = process.platform === "win32"
    ? path.join(venv, "Scripts", "python.exe")
    : path.join(venv, "bin", "python");
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const syncing = args[0] === "sync";
    const verifying = command === python;
    return fakeChild(verifying ? "ok\n" : "", syncing
      ? () => {
          fs.mkdirSync(path.dirname(python), { recursive: true });
          fs.writeFileSync(python, "fixture python");
        }
      : undefined);
  };
  const context = {
    dataRoot,
    appRoot,
    env: {
      PATH: tools,
      PATHEXT: ".EXE",
      MONEY_PRINTER_ROOT: runtime,
      BREADBOARD_MANAGED_SETUP_EXCLUSION: "2",
      BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
    },
    signal: new AbortController().signal,
    spawnImpl,
  };
  const installed = await executeManagedSetup(
    { protocolVersion: 1, operation: "money-printer", action: "install" },
    context,
  );
  assert.equal(installed.ok, true);
  assert.equal(fs.existsSync(path.join(runtime, "app", "asgi.py")), true);
  assert.match(fs.readFileSync(path.join(runtime, "config.toml"), "utf8"), /user-value/u);
  assert.equal(fs.existsSync(path.join(runtime, "storage", "local_videos", "fixture.mp4")), true);
  assert.equal(fs.existsSync(path.join(runtime, ".venv")), false);
  assert.equal(fs.existsSync(python), true);
  assert.equal(launches[0].options.cwd, runtime);
  assert.equal(launches[0].options.env.UV_PROJECT_ENVIRONMENT, venv);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
  }
  // A repair updates fixed dependency manifests while retaining the writable
  // app clone, even when its config/media differ from the original bundle.
  fs.writeFileSync(path.join(runtime, "config.toml"), "[app]\nuser_setting = 'retained'\n");
  fs.writeFileSync(path.join(runtime, "storage", "local_videos", "fixture.mp4"), "retained media\n");
  const repairedManifests = {
    "requirements.txt": "edge-tts==7.3.1\n",
    "pyproject.toml": '[project]\nname = "moneyprinterturbo"\ndependencies = ["edge-tts==7.3.1"]\n',
    "uv.lock": 'version = 1\n# owned repaired lock fixture\n',
  };
  for (const [name, contents] of Object.entries(repairedManifests)) fs.writeFileSync(path.join(source, name), contents);
  const beforeRepair = launches.length;
  const repaired = await executeManagedSetup(
    { protocolVersion: 1, operation: "money-printer", action: "reinstall" }, context,
  );
  assert.equal(repaired.ok, true);
  assert.equal(launches[beforeRepair].args[0], "sync");
  for (const [name, contents] of Object.entries(repairedManifests)) assert.equal(fs.readFileSync(path.join(runtime, name), "utf8"), contents);
  assert.match(fs.readFileSync(path.join(runtime, "config.toml"), "utf8"), /user_setting = 'retained'/);
  assert.equal(fs.readFileSync(path.join(runtime, "storage", "local_videos", "fixture.mp4"), "utf8"), "retained media\n");
  const removed = await executeManagedSetup(
    { protocolVersion: 1, operation: "money-printer", action: "remove" },
    { ...context, spawnImpl: () => { throw new Error("remove must not spawn"); } },
  );
  assert.equal(removed.ok, true);
  assert.equal(fs.existsSync(venv), false);
  assert.equal(fs.existsSync(path.join(runtime, "storage", "local_videos", "fixture.mp4")), true);
});

test("managed Python installs link only a same-volume Windows cache", () => {
  assert.equal(managedUvLinkMode({UV_CACHE_DIR:"D:\\cache"},"D:\\agent\\.venv","win32"),"hardlink");
  assert.equal(managedUvLinkMode({UV_CACHE_DIR:"D:\\cache"},"\\\\?\\D:\\agent\\.venv","win32"),"hardlink");
  assert.equal(managedUvLinkMode({UV_CACHE_DIR:"D:\\cache"},"C:\\agent\\.venv","win32"),"copy");
  assert.equal(managedUvLinkMode({},"D:\\agent\\.venv","win32"),"copy");
  assert.equal(managedUvLinkMode({UV_CACHE_DIR:"relative-cache"},"D:\\agent\\.venv","win32"),"copy");
  assert.equal(managedUvLinkMode({UV_CACHE_DIR:"/cache"},"/agent/.venv","linux"),"copy");
});

test("fixed npm recipe commands work with an empty native PATH", async () => {
  const launcher = managedNpmLauncher();
  assert.ok(launcher.baseArgs.length, "The product Node runtime must include npm-cli.js");
  const result = await runManagedSetupCommand(process.platform === "win32" ? "npm.cmd" : "npm", ["--version"], {
    cwd: dashboardRoot, env: { SystemRoot: process.env.SystemRoot, PATH: "" },
    signal: new AbortController().signal, timeoutMs: 10_000,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/u);
});

test("managed npm runs through its Node installation without relying on PATH", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-managed-npm-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, path.basename(process.execPath));
  fs.copyFileSync(process.execPath, executable);
  const entry = path.join(root, "node_modules", "npm", "bin", "npm-cli.js");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const launcher = managedNpmLauncher(path.toNamespacedPath(executable));
  assert.equal(launcher.command, executable);
  const result = await runManagedSetupCommand(launcher.command, [...launcher.baseArgs, "--version"], {
    cwd: root, env: { SystemRoot: process.env.SystemRoot, PATH: "" },
    signal: new AbortController().signal, timeoutMs: 10_000,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["--version"]);
});

test("HyperFrames accepts Windows Runtime paths while rejecting redirected sources", {
  skip: process.platform !== "win32",
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-hyperframes-native-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "data");
  const appRoot = path.join(root, "app");
  const source = path.join(appRoot, "hyperframes");
  fs.mkdirSync(dataRoot);
  fs.mkdirSync(path.join(source, "skills", "hyperframes"), { recursive: true });
  fs.mkdirSync(path.join(source, "packages", "cli"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "hyperframes", "SKILL.md"), "# fixture");
  fs.writeFileSync(path.join(source, "packages", "cli", "package.json"), '{"version":"0.7.94"}');
  const launches = [];
  const context = {
    // Rust canonicalize supplies these extended-length paths to real workers.
    dataRoot: path.toNamespacedPath(dataRoot),
    appRoot: path.toNamespacedPath(appRoot),
    env: { HYPERFRAMES_ROOT: path.toNamespacedPath(source) },
    signal: new AbortController().signal,
    spawnImpl: (_command, args, options) => {
      launches.push(args);
      return fakeChild("0.7.94\n", () => {
        if (!args.includes("install")) return;
        const entry = path.join(options.cwd, "node_modules", "hyperframes", "bin", "hyperframes.mjs");
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.writeFileSync(entry, "export {};");
      });
    },
  };
  const request = { protocolVersion: 1, operation: "hyperframes", action: "install-cli" };
  assert.equal((await executeManagedSetup(request, context)).ok, true);
  assert.equal(launches.filter((args) => args.includes("install")).length, 1);

  // Normalizing the namespace must not allow a real junction or one in an ancestor.
  const redirected = path.join(root, "redirected");
  fs.symlinkSync(appRoot, redirected, "junction");
  await assert.rejects(executeManagedSetup(request, {
    ...context,
    env: { HYPERFRAMES_ROOT: path.toNamespacedPath(redirected) },
  }), /not found in this Breadboard installation/u);
  await assert.rejects(executeManagedSetup(request, {
    ...context,
    env: { HYPERFRAMES_ROOT: path.toNamespacedPath(path.join(redirected, "hyperframes")) },
  }), /not found in this Breadboard installation/u);
});

test("HyperFrames installs the clone-pinned CLI only under Runtime data", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-hyperframes-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-hyperframes-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "hyperframes");
  fs.mkdirSync(path.join(source, "skills", "hyperframes"), { recursive: true });
  fs.mkdirSync(path.join(source, "packages", "cli"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "hyperframes", "SKILL.md"), "# fixture\n");
  fs.writeFileSync(path.join(source, "packages", "cli", "package.json"), '{"version":"1.2.3"}\n');
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const installing = args.includes("install");
    return fakeChild(installing ? "" : "1.2.3\n", installing
      ? () => {
          const entry = path.join(
            options.cwd,
            "node_modules",
            "hyperframes",
            "bin",
            "hyperframes.mjs",
          );
          fs.mkdirSync(path.dirname(entry), { recursive: true });
          fs.writeFileSync(entry, "export {};\n");
        }
      : undefined);
  };
  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "hyperframes", action: "install-cli" },
    {
      dataRoot,
      appRoot,
      env: { PATH: process.env.PATH, OPENAI_API_KEY: "provider-secret" },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(
    fs.existsSync(path.join(dataRoot, "hyperframes-cli", "node_modules", "hyperframes", "bin", "hyperframes.mjs")),
    true,
  );
  assert.equal(fs.existsSync(path.join(source, "node_modules")), false);
  assert.match(launches[0].args[launches[0].args.indexOf("install") + 1], /^hyperframes@1\.2\.3$/u);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
    assert.ok(launch.options.cwd.startsWith(dataRoot));
    assert.equal(launch.options.env.HYPERFRAMES_SKIP_SKILLS, "1");
    assert.equal(launch.options.env.HYPERFRAMES_NO_UPDATE_CHECK, "1");
  }
  const again = await executeManagedSetup(
    { protocolVersion: 1, operation: "hyperframes", action: "install-cli" },
    { dataRoot, appRoot, env: { PATH: process.env.PATH }, signal: new AbortController().signal, spawnImpl },
  );
  assert.equal(again.ok, true);
  assert.equal(launches.filter((launch) => launch.args.includes("install")).length, 1);
});

test("OpenScience installs its pinned CLI and creates an isolated data workspace", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-openscience-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-openscience-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "openscience", "backend", "cli");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "package.json"), '{"version":"2.3.4"}\n');
  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const git = path.join(tools, process.platform === "win32" ? "git.EXE" : "git");
  fs.writeFileSync(git, "fixture");
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const installing = npmArguments(args)[0] === "install";
    const initializing = args[0] === "init";
    return fakeChild(installing || initializing ? "" : "2.3.4\n", () => {
      if (installing) {
        const entry = path.join(
          options.cwd,
          "node_modules",
          "@synsci",
          "openscience",
          "bin",
          "openscience",
        );
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.writeFileSync(entry, "#!/usr/bin/env node\n");
      }
      if (initializing) fs.mkdirSync(path.join(options.cwd, ".git"));
    });
  };
  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "openscience", action: "install" },
    {
      dataRoot,
      appRoot,
      env: {
        PATH: tools,
        PATHEXT: ".EXE",
        BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
      },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(
    fs.existsSync(path.join(dataRoot, "openscience-cli", "node_modules", "@synsci", "openscience", "bin", "openscience")),
    true,
  );
  const workspace = path.join(dataRoot, "openscience-workspace");
  assert.equal(fs.existsSync(path.join(workspace, "package.json")), true);
  assert.equal(fs.existsSync(path.join(workspace, ".git")), true);
  assert.equal(fs.existsSync(path.join(appRoot, "openscience", "node_modules")), false);
  assert.equal(launches.length, 3);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
    assert.ok(launch.options.cwd.startsWith(dataRoot));
  }
});

test("OpenWork copies a bounded source closure and installs only in Runtime data", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-openwork-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-openwork-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const source = path.join(appRoot, "openwork");
  for (const relative of [
    ["apps", "server", "src", "cli.ts"],
    ["packages", "paths", "index.ts"],
    ["packages", "types", "index.ts"],
    ["constants.json"],
  ]) {
    const target = path.join(source, ...relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, relative.at(-1) === "constants.json" ? "{}\n" : "export {};\n");
  }
  fs.writeFileSync(
    path.join(source, "apps", "server", "package.json"),
    '{"name":"@openwork/server","version":"3.4.5","dependencies":{"@opencode-ai/sdk":"1.0.0"}}\n',
  );
  const dependencyStore = path.join(appRoot, "pnpm-store");
  fs.mkdirSync(dependencyStore);
  fs.writeFileSync(path.join(dependencyStore, "not-source.txt"), "must not be copied");
  for (const name of ["paths", "types"]) {
    fs.symlinkSync(dependencyStore, path.join(source, "packages", name, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
  }
  const bun = path.join(dataRoot, process.platform === "win32" ? "bun.exe" : "bun");
  fs.writeFileSync(bun, "fixture");
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    const installing = npmArguments(args)[0] === "install";
    return fakeChild(installing ? "installed\n" : "1.2.0\n", installing
      ? () => fs.mkdirSync(
          path.join(options.cwd, "node_modules", "@opencode-ai", "sdk"),
          { recursive: true },
        )
      : undefined);
  };
  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "openwork", action: "prepare-server" },
    {
      dataRoot,
      appRoot,
      env: {
        PATH: process.env.PATH,
        OPENWORK_BUN_PATH: bun,
        OPENAI_API_KEY: "provider-secret",
      },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  const prepared = path.join(dataRoot, "openwork-runtime");
  assert.equal(fs.existsSync(path.join(prepared, "apps", "server", "src", "cli.ts")), true);
  assert.equal(
    fs.existsSync(path.join(prepared, "apps", "server", "node_modules", "@opencode-ai", "sdk")),
    true,
  );
  assert.equal(fs.existsSync(path.join(prepared, "breadboard-source.json")), true);
  assert.equal(fs.existsSync(path.join(source, "apps", "server", "node_modules")), false);
  for (const name of ["paths", "types"]) {
    assert.equal(fs.existsSync(path.join(prepared, "packages", name, "node_modules")), false);
  }
  assert.equal(launches.length, 2);
  assert.ok(launches.find((launch) => npmArguments(launch.args)[0] === "install").args.includes("--install-links"),
    "local workspace packages must survive publishing the staging directory");
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
  }
  fs.symlinkSync(dependencyStore, path.join(source, "apps", "server", "src", "indirect-source"),
    process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(executeManagedSetup(
    { protocolVersion: 1, operation: "openwork", action: "prepare-server" },
    { dataRoot, appRoot, env: { OPENWORK_BUN_PATH: bun },
      signal: new AbortController().signal, spawnImpl },
  ), /contains an indirect path/);
  assert.equal(fs.existsSync(path.join(prepared, "breadboard-source.json")), true,
    "a rejected source must preserve the prepared runtime");
});

test("MatrAIx installs into its Runtime service venv without an editable source write", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-matraix-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-matraix-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const root = path.join(appRoot, "MatrAIx-Persona-8B");
  for (const relative of [
    ["environment", "runtime", "harbor", "README.md"],
    ["src", "matraix", "cli.py"],
    ["pyproject.toml"],
    ["packages", "playground", "pyproject.toml"],
  ]) {
    const target = path.join(root, ...relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "# fixture\n");
  }
  const bridge = path.join(appRoot, "scripts", "matraix-bridge.py");
  fs.mkdirSync(path.dirname(bridge));
  fs.writeFileSync(bridge, "# fixture\n");
  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const uv = path.join(tools, process.platform === "win32" ? "uv.EXE" : "uv");
  fs.writeFileSync(uv, "fixture");
  const venv = path.join(dataRoot, "runtime-v2", "services", "matraix", ".venv");
  const python = process.platform === "win32"
    ? path.join(venv, "Scripts", "python.exe")
    : path.join(venv, "bin", "python");
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    return fakeChild(command === python ? '{"event":"check.ok"}\n' : "", args[0] === "venv"
      ? () => {
          fs.mkdirSync(path.dirname(python), { recursive: true });
          fs.writeFileSync(python, "fixture");
        }
      : undefined);
  };
  const result = await executeManagedSetup(
    { protocolVersion: 1, operation: "matraix", action: "install-runtime" },
    {
      dataRoot,
      appRoot,
      env: { PATH: tools, PATHEXT: ".EXE", OPENAI_API_KEY: "provider-secret" },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(python), true);
  assert.equal(fs.existsSync(path.join(root, ".venv")), false);
  const install = launches.find((launch) => launch.args[0] === "pip");
  assert.ok(install);
  assert.equal(install.args.includes("-e"), false);
  assert.ok(install.args.includes(root));
  assert.ok(install.args.includes(path.join(root, "packages", "playground")));
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.OPENAI_API_KEY, undefined);
  }
});

for (const splitStorage of [false, true]) test(`SubsAI builds and removes its environment with ${splitStorage ? "separate" : "shared"} storage`, async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-subsai-data-"));
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-subsai-app-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const root = path.join(appRoot, "subsai");
  const bulkRoot = splitStorage ? fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-subsai-bulk-")) : dataRoot;
  const storageEnv = splitStorage ? { BREADBOARD_BULK_DATA_DIR: bulkRoot } : {};
  if (splitStorage) t.after(() => fs.rmSync(bulkRoot, { recursive: true, force: true }));
  for (const relative of [
    ["src", "subsai", "cli.py"],
    ["src", "subsai", "configs.py"],
    ["pyproject.toml"],
  ]) {
    const target = path.join(root, ...relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "# fixture\n");
  }
  const tools = path.join(dataRoot, "fixture-tools");
  fs.mkdirSync(tools);
  const uv = path.join(tools, process.platform === "win32" ? "uv.EXE" : "uv");
  fs.writeFileSync(uv, "fixture");
  const venv = path.join(bulkRoot, "runtime-v2", "services", "subsai", ".venv");
  const legacy = path.join(dataRoot, "runtime-v2", "services", "subsai", ".venv");
  const models = path.join(path.dirname(legacy), "models", "previous-download");
  fs.mkdirSync(path.dirname(models), { recursive: true });
  fs.writeFileSync(models, "model");
  const python = process.platform === "win32"
    ? path.join(venv, "Scripts", "python.exe")
    : path.join(venv, "bin", "python");
  const launches = [];
  const spawnImpl = (command, args, options) => {
    launches.push({ command, args, options });
    return fakeChild(command === python ? "ok\n" : "", args[0] === "venv"
      ? () => {
          fs.mkdirSync(path.dirname(python), { recursive: true });
          fs.writeFileSync(python, "fixture");
        }
      : undefined);
  };
  const build = await executeManagedSetup(
    { protocolVersion: 1, operation: "subsai", action: "build-subtitles" },
    {
      dataRoot,
      appRoot,
      env: {
        PATH: tools,
        PATHEXT: ".EXE",
        BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "runtime-secret",
        ...storageEnv,
      },
      signal: new AbortController().signal,
      spawnImpl,
    },
  );
  assert.equal(build.ok, true);
  if (splitStorage) {
    assert.ok(fs.existsSync(path.join(venv, ".breadboard-bulk-ready.json")));
    assert.equal(fs.existsSync(legacy), false);
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, "old-dependency"), "");
  }
  assert.equal(fs.existsSync(path.join(venv, "breadboard-models.json")), true);
  assert.equal(fs.existsSync(path.join(root, ".venv")), false);
  const dependencyInstall = launches.find((launch) => launch.args.includes("torch==2.2.0"));
  const packageInstall = launches.find((launch) => launch.args.includes("--no-deps"));
  assert.ok(dependencyInstall);
  assert.ok(packageInstall);
  assert.equal(packageInstall.args.at(-1), root);
  for (const launch of launches) {
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN, undefined);
  }
  const removed = await executeManagedSetup(
    { protocolVersion: 1, operation: "subsai", action: "remove-subtitles" },
    {
      dataRoot,
      appRoot,
      signal: new AbortController().signal,
      spawnImpl: () => { throw new Error("remove must not spawn"); },
      env: storageEnv,
    },
  );
  assert.equal(removed.ok, true);
  assert.equal(fs.existsSync(venv), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.readFileSync(models, "utf8"), "model");
});

test("cancellation kills the attached command root", async () => {
  const controller = new AbortController();
  let killed = false;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      killed = true;
      setImmediate(() => child.emit("close", null, null));
      return true;
    };
    setImmediate(() => controller.abort(new DOMException("cancelled", "AbortError")));
    return child;
  };
  await assert.rejects(
    runManagedSetupCommand("fixed", ["fixed"], {
      cwd: os.tmpdir(),
      env: {},
      signal: controller.signal,
      timeoutMs: 30_000,
      spawnImpl,
    }),
    /cancelled/u,
  );
  assert.equal(killed, true);
});

test("setup cancellation escalates a stalled child and releases inherited output pipes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const alreadyExited of [false, true]) {
    const controller = new AbortController();
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const signals = [];
    child.kill = (signal = "SIGTERM") => { signals.push(signal); return true; };
    const result = runManagedSetupCommand("fixture", [], {
      cwd: os.tmpdir(), env: {}, timeoutMs: 30_000, signal: controller.signal,
      spawnImpl: () => child,
    });
    if (alreadyExited) child.emit("exit", 0, null);
    controller.abort(new Error("cancelled setup"));
    t.mock.timers.tick(1_000);
    assert.deepEqual(signals, alreadyExited ? [] : ["SIGTERM", "SIGKILL"]);
    assert.ok(child.stdout.destroyed && child.stderr.destroyed);
    child.emit("close", alreadyExited ? 0 : null, alreadyExited ? null : "SIGKILL");
    await assert.rejects(result, /cancelled setup/);
  }
});

test("one fresh check worker writes a fenced result and exits", async (t) => {
  const current = jobFixture();
  t.after(() => fs.rmSync(current.dataRoot, { recursive: true, force: true }));
  const child = spawn(process.execPath, [workerPath, "start.json"], {
    cwd: current.attemptRoot,
    env: { ...process.env },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const interruptedPublication = path.join(current.jobRoot, `result.json.pending.${child.pid}`);
  fs.writeFileSync(interruptedPublication, "previous attempt", { flag: "wx" });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-32 * 1024); });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("The managed setup worker did not exit."));
    }, 15_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.equal(fs.readFileSync(interruptedPublication, "utf8"), "previous attempt");
  assert.deepEqual(exit, { code: 0, signal: null }, stderr);
  const events = stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(events[0].type, "ready");
  assert.equal(events.at(-1).type, "complete");
  const result = JSON.parse(fs.readFileSync(path.join(current.jobRoot, "result.json"), "utf8"));
  assert.deepEqual(result.identity, current.identity);
  assert.equal(result.completionSequence, events.at(-1).sequence);
  assert.equal(result.result.ok, false);
  assert.match(result.result.message, /not installed/u);
});

test("migrated setup routes have no direct installer fallback", () => {
  const services = [
    "bolt-slides",
    "career-ops",
    "deep-tutor",
    "deer-flow",
    "hyperframes",
    "legal",
    "matraix",
    "money-printer",
    "openmontage",
    "openscience",
    "openwork",
    "resource2skill",
    "shorts",
    "stock-analyst",
    "tradingagents",
    "vibe-trading",
    "wardrobe",
  ];
  for (const serviceId of services) {
    const route = fs.readFileSync(
      path.join(dashboardRoot, "src", "app", "api", serviceId, "setup", "route.ts"),
      "utf8",
    );
    const setup = fs.readFileSync(
      path.join(dashboardRoot, "src", "lib", serviceId, "setup.ts"),
      "utf8",
    );
    assert.match(route, /runManagedSetupJob\(\{/u, serviceId);
    assert.match(route, /signal: request\.signal/u, serviceId);
    assert.doesNotMatch(route, /node:child_process|\bspawn\s*\(|runSetupAction/u, serviceId);
    assert.doesNotMatch(
      setup,
      /node:child_process|\bspawn\s*\(|runCommand|rmSync|stopService/u,
      serviceId,
    );
  }
  const videoUseRoute = fs.readFileSync(
    path.join(dashboardRoot, "src", "app", "api", "video-use", "setup", "route.ts"),
    "utf8",
  );
  const subsaiSetup = fs.readFileSync(
    path.join(dashboardRoot, "src", "lib", "subsai", "setup.ts"),
    "utf8",
  );
  assert.match(videoUseRoute, /serviceId: "subsai"/u);
  assert.match(videoUseRoute, /signal: request\.signal/u);
  assert.doesNotMatch(videoUseRoute, /node:child_process|\bspawn\s*\(|buildEnvironment|removeEnvironment/u);
  assert.doesNotMatch(subsaiSetup, /node:child_process|\bspawn\s*\(|rmSync|run\(/u);
  const comfyUiRoute = fs.readFileSync(
    path.join(dashboardRoot, "src", "app", "api", "comfyui", "route.ts"),
    "utf8",
  );
  const comfyUiServer = fs.readFileSync(
    path.join(dashboardRoot, "src", "lib", "comfyui", "server.ts"),
    "utf8",
  );
  assert.match(comfyUiRoute, /submitManagedSetupJob\(\{/u);
  assert.match(comfyUiRoute, /serviceId: "comfyui"/u);
  assert.match(comfyUiRoute, /signal: request\.signal/u);
  assert.doesNotMatch(comfyUiRoute, /node:child_process|\bspawn\s*\(|detached:/u);
  assert.doesNotMatch(comfyUiServer, /node:child_process|\bspawn\s*\(|detached:/u);
  const client = fs.readFileSync(
    path.join(dashboardRoot, "src", "lib", "runtime-v2", "managed-setup-job.ts"),
    "utf8",
  );
  assert.match(client, /jobType: "managed-setup"/u);
  assert.match(client, /operation: input\.serviceId/u);
  assert.match(client, /export async function submitManagedSetupJob/u);
  assert.match(client, /cancelRuntimeJob\(jobAuthority, jobId\)/u);
});

test("the setup worker source closure is self-contained and has no dynamic app module dispatch", () => {
  const executor = fs.readFileSync(
    path.join(dashboardRoot, "scripts", "runtime-v2-managed-setup-executor.mjs"),
    "utf8",
  );
  const worker = fs.readFileSync(workerPath, "utf8");
  assert.doesNotMatch(executor, /pathToFileURL|DYNAMIC_SETUP_DISPATCH|sourceRoot/u);
  assert.doesNotMatch(worker, /worker-src|sourceRoot/u);
  assert.match(executor, /detached: false/u);
  assert.match(executor, /PYTHONDONTWRITEBYTECODE = "1"/u);
});

test("Claude account routes cross the authenticated finite-job boundary", () => {
  const implementation = fs.readFileSync(
    path.join(dashboardRoot, "src", "lib", "claude-code.ts"),
    "utf8",
  );
  const client = fs.readFileSync(
    path.join(dashboardRoot, "src", "lib", "runtime-v2", "claude-account-job.ts"),
    "utf8",
  );
  assert.doesNotMatch(implementation, /node:child_process|\bexecFile\s*\(|\bspawn\s*\(/u);
  assert.match(implementation, /runClaudeAccountJob\(\{/u);
  assert.match(client, /jobType: "claude-account"/u);
  assert.match(client, /workerKind !== "claude-account-node"/u);
  assert.match(client, /cancelRuntimeJob\(jobAuthority, jobId\)/u);
  assert.match(client, /operation: "claude-code"/u);
  for (const relative of [
    ["cliproxy", "login", "route.ts"],
    ["cliproxy", "accounts", "route.ts"],
    ["cliproxy", "status", "route.ts"],
    ["cliproxy", "sync", "route.ts"],
  ]) {
    const route = fs.readFileSync(
      path.join(dashboardRoot, "src", "app", "api", ...relative),
      "utf8",
    );
    assert.match(route, /requireUserId\(\)/u);
    assert.doesNotMatch(route, /node:child_process|\bexecFile\s*\(|\bspawn\s*\(/u);
  }
});

test("developer provisioning scripts are explicit external boundaries with no product caller", () => {
  for (const name of ["setup-audio-analyzer.mjs", "setup-google-images.mjs"]) {
    const script = fs.readFileSync(path.join(repositoryRoot, "scripts", name), "utf8");
    assert.match(script, /EXTERNAL PROVISIONING BOUNDARY/u);
  }
  const productSources = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (/\.(?:ts|tsx|js|mjs)$/u.test(entry.name)) {
        productSources.push(fs.readFileSync(target, "utf8"));
      }
    }
  };
  visit(path.join(repositoryRoot, "dashboard", "src"));
  visit(path.join(repositoryRoot, "desktop", "src"));
  const product = productSources.join("\n");
  assert.doesNotMatch(product, /setup-audio-analyzer\.mjs|setup-google-images\.mjs/u);
});

test("Claude account jobs add, switch and sign out one isolated subscription", async t => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-claude-profiles-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const executable = path.join(dataRoot, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(executable, "fixture");
  const root = path.join(dataRoot, ".claude");
  const signedIn = new Map([[root, "one@example.test"]]);
  const actions = [];
  const context = { dataRoot, appRoot: dataRoot, signal: new AbortController().signal,
    env: { CLAUDE_CONFIG_DIR: root, CLAUDE_CLI_PATH: executable },
    spawnImpl: (_exe, args, { env }) => {
      const directory = env.CLAUDE_CONFIG_DIR;
      actions.push([args[1], directory]);
      if (args[1] === "login") signedIn.set(directory, "two@example.test");
      if (args[1] === "logout") signedIn.delete(directory);
      return fakeChild(JSON.stringify({ loggedIn: signedIn.has(directory), email: signedIn.get(directory) }));
    },
  };
  const run = (action, profile) => executeManagedSetup({
    protocolVersion: 1, operation: "claude-code", action, ...(profile ? { profile } : {}),
  }, context);
  assert.equal((await run("login")).ok, true);
  const added = JSON.parse((await run("profiles")).detail).accounts;
  assert.deepEqual(added.map(row => row.email), ["two@example.test", "one@example.test"]);
  await run("activate", "default");
  assert.equal(JSON.parse((await run("profiles")).detail).accounts[0].id, "default");
  await run("logout", added[0].id);
  assert.deepEqual(JSON.parse((await run("profiles")).detail).accounts.map(row => row.id), ["default"]);
  assert.equal(actions.find(([action]) => action === "logout")[1], actions.find(([action]) => action === "login")[1]);
  assert.equal(signedIn.get(root), "one@example.test");
});
