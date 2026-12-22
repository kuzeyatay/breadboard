import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

// Use the real lifecycle, probes, and child processes. Each fake executable
// waits at a known step so Stop races a pending operation deterministically.
async function fixture(t, agent, hold = "http") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "service-stop-"));
  const directory = JSON.stringify(root);
  const executable = path.join(root, "fixture.mjs");
  fs.writeFileSync(executable, `
    import fs from "node:fs";
    import http from "node:http";
    import path from "node:path";
    const root = ${directory};
    const [stage, port] = process.argv.slice(2);
    const ready = () => fs.existsSync(path.join(root, "release"));
    let interval;
    function atGate(name, next) {
      if (ready() || name !== ${JSON.stringify(hold)}) return next();
      fs.writeFileSync(path.join(root, "waiting"), name);
      interval = setInterval(() => { if (ready()) { clearInterval(interval); next(); } }, 20);
    }
    const server = http.createServer((req, res) => atGate("http", () => {
      const once = path.join(root, "fail-once");
      if (fs.existsSync(once)) {
        fs.unlinkSync(once);
        res.writeHead(503).end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({success:true, status:"ok", version:"1", ready:true, id:"fixture", canExecuteProjectCode:true, items:[{id:"fixture"}]}));
    }));
    if (${JSON.stringify(hold)} === "disconnect") {
      const command = path.join(root, "drop-" + process.pid);
      // Keep the process alive even when its listener disappears.
      setInterval(() => {
        if (!fs.existsSync(command)) return;
        const reopen = fs.readFileSync(command, "utf8") === "reopen";
        fs.unlinkSync(command);
        server.close(() => {
          fs.writeFileSync(path.join(root, "offline-" + process.pid), "");
          if (reopen) setTimeout(() => server.listen(Number(port), "127.0.0.1"), 100);
        });
        server.closeAllConnections();
      }, 20);
    }
    server.listen(Number(port), "127.0.0.1", () => {
      if (stage === "engine" || stage === "server") atGate(stage, () => {
        console.log((stage === "engine" ? "opencode" : "openwork") + " server listening on http://127.0.0.1:" + port);
      });
    });
  `);
  const childrenKey = "service-stop-test:" + root;
  const children = globalThis[childrenKey] = [];
  t.after(async () => {
    fs.writeFileSync(path.join(root, "release"), "");
    await Promise.all(children.filter(c => c.pid && c.exitCode === null && c.signalCode === null).map(c =>
      new Promise(resolve => { c.once("exit", resolve); c.kill("SIGKILL"); })));
    delete globalThis[childrenKey];
    fs.rmSync(root, {recursive:true, force:true});
  });
  const stubs = {
    "node:child_process": `import { spawn as launch } from "fixture-native-spawn";
      export function spawn(exe, args, opts) {
        const index = args.indexOf("--port");
        const port = index < 0 ? args.at(-1) : args[index+1];
        const stage = args.includes("--host-token") ? "server" : args.includes("--cors") ? "engine" : "worker";
        const child = launch(process.execPath, [${JSON.stringify(executable)}, stage, port], opts);
        globalThis[${JSON.stringify(childrenKey)}].push(child);
        return child;
      }`,
    "./runtime.ts": `
      export const resolveLauncher = () => ({command:"fixture",baseArgs:[]});
      export const venvPython = () => "fixture";
      export const tasksDirectory = () => ${directory};
      export const resolveMoneyPrinterRoot = () => ({root:${directory}});
      export const moneyPrinterEnv = () => process.env;
      export const invalidateHealth = () => {};
      export const setCurrentServiceUrl = () => {};
      export const wardrobeRuntimeRoot = () => ${directory};
      export const resolveWardrobeRoot = () => ${directory};
      export const viteEntry = () => "fixture";
      export const modelReferencePath = () => null;
      export const wardrobeDataDir = () => ${directory};
      export const openworkEnv = () => process.env;
      export const resolveBun = () => ({found:true,path:"fixture"});
      export const resolvePreparedServer = () => ({found:true,path:${JSON.stringify(executable)}});
      export const resolveEngineLauncher = () => ({command:"fixture",prefix:[]});
      export const runtimeAvailability = () => ({available:true});
      export const serverStateRoot = () => ${directory};
      export const workspaceRoot = () => ${directory};
      export const classroomDataDir = () => ${directory};
      export const classroomRuntimeRoot = () => ${directory};
      export const classroomProcessEnvironment = env => env;
      export const nextEntry = () => "fixture";
      export const resolveGodsEyeRoot = () => ${directory};
    `,
    "./setup.ts": `export const ensureWorkspace = () => ${directory}; export const ensureClassroomDataLink = () => {};`,
    "./state-paths.ts": `export const plainOpensciencePath = x => x; export const configRoot = () => ${directory};
      export const dataRoot = configRoot; export const workspaceRoot = configRoot;`,
    "./config.ts": 'export const readConfig = () => ({provider:{chatmock:{models:{test:{}}}}});',
    "./config-file.ts": "export const ownedSettings = opts => ({model:opts.model}); export const writeMoneyPrinterConfig = ownedSettings;",
    "./credentials.ts": 'export const credentialFingerprint = () => "fixture"; export const googleMapsKeyValue = () => null; export const GOOGLE_MAPS_ENV = "FAKE_MAP_KEY";',
    "../agent-browser/provider.ts": 'export const chatmockApiKeyValue = () => "fixture";',
    "../system-prompts/service.ts": `import fs from "node:fs";
      export const systemPromptRevision = () => fs.existsSync(${JSON.stringify(path.join(root, "revision-2"))}) ? 2 : 1;`,
    "../api-anything/agents.ts": "export const apiAnythingPublicMcpConfig = () => ({});",
    "./prompt.ts": 'export const workspaceAgentPrompt = () => "fixture";',
    "../hermes/artifact-image-service.ts": 'export const generateArtifactImage = () => {}; export const isGeneratedImageSize = () => false;',
  };
  const output = path.join(root, "service.mjs");
  await build({
    entryPoints:[path.resolve(import.meta.dirname, "../src/lib", agent, "service.ts")],
    bundle:true, platform:"node", format:"esm", outfile:output,
    plugins:[{name:"fixture", setup(builder) {
      builder.onResolve({filter:/.*/}, args => {
        if (args.path === "fixture-native-spawn") return {path:"node:child_process", external:true};
        if (Object.hasOwn(stubs, args.path)) return {path:args.path, namespace:"fixture"};
      });
      builder.onLoad({filter:/.*/, namespace:"fixture"}, args => ({contents:stubs[args.path]}));
    }}],
  });
  const service = await import(pathToFileURL(output).href);
  t.after(() => service.stopService());
  const options = {model:"test", quality:"auto", userId:1, upstreamUrl:"http://127.0.0.1:1", baseUrl:"http://127.0.0.1:1", apiKey:"fixture", prompt:{deliverFiles:false, allowCommands:false}};
  async function waitForGate() {
    const deadline = Date.now() + 8_000;
    while (!fs.existsSync(path.join(root, "waiting"))) {
      assert.ok(Date.now() < deadline, "fixture did not reach the pending startup operation");
      await delay(20);
    }
  }
  return {service, options, children, root, waitForGate};
}

for (const [agent, stage] of [
  ["classroom","http"], ["gods-eye","http"], ["openscience","http"], ["wardrobe","http"],
  ["money-printer","http"], ["openwork","engine"], ["openwork","server"], ["openwork","http"],
]) {
  test(`${agent} stops during ${stage} startup and permits an immediate fresh start`, {timeout:20_000}, async t => {
    const {service, options, children, root, waitForGate} = await fixture(t, agent, stage);
    const start = () => service.ensureService(options);
    const first = start();
    const joined = start();
    await waitForGate();
    const original = [...children];
    const bridge = agent === "wardrobe" ? globalThis.__breadboardWardrobeBridge : undefined;
    const queued = service.ensureService({...options, model:"another", userId:2});
    const outcomes = Promise.allSettled([first, joined, queued]);
    const stopped = service.stopService();
    const replacement = start();
    await stopped;
    assert.ok(original.every(c => c.exitCode !== null || c.signalCode !== null), "Stop acknowledged a live child");
    for (const result of await outcomes) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.name, "AbortError");
    }
    if (bridge) assert.equal(bridge.server.listening, false);
    fs.writeFileSync(path.join(root, "release"), "");
    const fresh = await replacement;
    assert.equal(service.currentService().startedAt, fresh.startedAt);
    assert.ok(children.length > original.length);
    await service.stopService();
    assert.equal(service.currentService(), null);
    assert.ok(children.every(c => c.exitCode !== null || c.signalCode !== null));
  });
}

async function dropListener(root, child, reopen = false) {
  fs.writeFileSync(path.join(root, "drop-" + child.pid), reopen ? "reopen" : "stay");
  const marker = path.join(root, "offline-" + child.pid);
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(marker)) {
    assert.ok(Date.now() < deadline, "listener did not close");
    await delay(10);
  }
  fs.unlinkSync(marker);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
}

for (const agent of ["classroom", "gods-eye", "openscience", "wardrobe", "money-printer", "openwork"]) {
  test(`${agent} replaces a live process that lost its listener, once`, { timeout: 20_000 }, async t => {
    const {service, options, children, root} = await fixture(t, agent, "disconnect");
    const start = () => service.ensureService(options);
    const first = await start();
    const original = [...children];
    await dropListener(root, original[0]);
    const [fresh, joined] = await Promise.all([start(), start()]);
    assert.equal(children.length, 2 * original.length);
    assert.ok(original.every(c => c.exitCode !== null || c.signalCode !== null));
    assert.notEqual(fresh.startedAt, first.startedAt);
    assert.equal(joined.startedAt, fresh.startedAt);
    assert.equal(service.currentService().startedAt, fresh.startedAt);
  });
}

for (const agent of ["classroom", "money-printer", "openwork"]) {
  test(`${agent} keeps a service across a transient probe failure`, { timeout: 20_000 }, async t => {
    const {service, options, children, root} = await fixture(t, agent, "disconnect");
    const first = await service.ensureService(options);
    const count = children.length;
    if (agent === "classroom") await dropListener(root, children[0], true);
    else fs.writeFileSync(path.join(root, "fail-once"), "");
    assert.equal((await service.ensureService(options)).startedAt, first.startedAt);
    assert.equal(children.length, count);
  });
}

test("Stop cancels a Classroom link reopen while the listener is being rechecked", { timeout: 20_000 }, async t => {
  const {service, options, children, root} = await fixture(t, "classroom", "disconnect");
  await service.ensureService(options);
  await dropListener(root, children[0]);
  const pending = service.reopenService();
  assert.ok(pending);
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await delay(50);
  await Promise.all([service.stopService(), rejected]);
  assert.equal(children.length, 1);
  assert.equal(service.currentService(), null);
  const replacement = await service.reopenService();
  assert.equal(replacement.model, options.model);
  assert.equal(children.length, 2);
});

test("Wardrobe replaces a worker that lost its image bridge", { timeout: 20_000 }, async t => {
  const {service, options, children} = await fixture(t, "wardrobe", "disconnect");
  await service.ensureService(options);
  const bridge = globalThis.__breadboardWardrobeBridge;
  bridge.close();
  await service.ensureService(options);
  assert.equal(children.length, 2);
  assert.notEqual(globalThis.__breadboardWardrobeBridge.apiKey, bridge.apiKey);
  assert.equal(globalThis.__breadboardWardrobeBridge.server.listening, true);
});

for (const agent of ["classroom", "money-printer", "wardrobe", "openwork"]) {
  test(`${agent} rechecks distinct settings submitted during startup`, {timeout:20_000}, async t => {
    const {service, options, children, root, waitForGate} = await fixture(t, agent);
    const first = service.ensureService(options);
    await waitForGate();
    const original = [...children];
    const same = service.ensureService({...options});
    const next = service.ensureService({...options, model:"another", userId:2});
    fs.writeFileSync(path.join(root, "release"), "");
    const [a, b, changed] = await Promise.all([first, same, next]);
    assert.equal(a.startedAt, b.startedAt);
    assert.equal(children.length, 2 * original.length);
    assert.ok(original.every(c => c.exitCode !== null || c.signalCode !== null));
    if (agent === "wardrobe") assert.equal(globalThis.__breadboardWardrobeBridge.userId, 2);
    else if (agent === "openwork") assert.ok(changed.models.includes("another"));
    else assert.equal(changed.model, "another");
    await service.stopService();
  });
}

test("Wardrobe releases the image bridge and active requests after its server exits", { timeout: 15_000 }, async t => {
  const { service, options, children, root } = await fixture(t, "wardrobe");
  fs.writeFileSync(path.join(root, "release"), "");
  const upstreamClosed = Promise.withResolvers();
  const upstream = http.createServer((_request, response) => {
    response.once("close", upstreamClosed.resolve);
    response.write("one chunk");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const settings = { ...options, upstreamUrl: `http://127.0.0.1:${upstream.address().port}` };
  await service.ensureService(settings);
  const bridge = globalThis.__breadboardWardrobeBridge;
  const stream = await fetch(bridge.baseUrl + "/responses", {
    headers: { authorization: `Bearer ${bridge.apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  const reader = stream.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "one chunk");
  const child = children[0];
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.equal(service.currentService(), null);
  assert.equal(bridge.server.listening, false, "the image bridge still accepts requests after the owner exited");
  await upstreamClosed.promise;
  await assert.rejects(reader.read());
  await service.ensureService(settings);
  assert.notEqual(globalThis.__breadboardWardrobeBridge.apiKey, bridge.apiKey);
});

test("OpenWork restarts when a prompt changes after its engine config was written", {timeout:20_000}, async t => {
  const {service, options, children, root, waitForGate} = await fixture(t, "openwork", "engine");
  const first = service.ensureService(options);
  await waitForGate();
  fs.writeFileSync(path.join(root, "revision-2"), "");
  const next = service.ensureService(options);
  fs.writeFileSync(path.join(root, "release"), "");
  const [before, after] = await Promise.all([first, next]);
  assert.equal(before.promptRevision, 1);
  assert.equal(after.promptRevision, 2);
  assert.equal(children.length, 4);
  await service.stopService();
});
