import assert from "node:assert/strict";
import { once } from "node:events";
import { registerHooks } from "node:module";
import net from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { BambuStore } from "../src/lib/bambu/store.ts";
import { startBambuService } from "../scripts/runtime-v2-bambu-service.mjs";

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return { shortCircuit: true, url: "data:text/javascript,export {}" };
  return next(specifier, context);
} });
const { ensureBambuRuntime, releaseIdleBambuRuntime } = await import("../src/lib/bambu/runtime-client.ts");
hooks.deregister();

function environment(t) {
  const values = {
    BREADBOARD_RUNTIME_V2_ACTIVE: "true",
    BREADBOARD_SUPERVISOR_CONTROL_URL: "http://127.0.0.1:20001",
    BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "private-fixture-".repeat(3),
    BREADBOARD_BAMBU_SERVICE_URL: "http://127.0.0.1:20002",
    BREADBOARD_BAMBU_SERVICE_TOKEN: "private-service-".repeat(3),
    BREADBOARD_BAMBU_DASHBOARD_ORIGIN: "http://127.0.0.1:20003",
  };
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function createStore(t) {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY)");
  t.after(() => db.close());
  return new BambuStore(db);
}

function fixture(t) {
  environment(t);
  const store = createStore(t);
  const state = { issued: 0, releases: [], held: new Set(), offline: false, ready: true };
  const rows = (target = store) => target.db.prepare("SELECT lease_id FROM bambu_runtime_leases ORDER BY lease_id").all().map(row => row.lease_id);
  t.mock.method(globalThis, "fetch", async input => {
    const { pathname } = new URL(input);
    const serviceId = "bambu-printer";
    if (pathname === "/v1/services/bambu-printer/lease-contract") {
      return Response.json({ protocolVersion: 1, serviceId, acquireTimeoutMs: 180_000 });
    }
    if (pathname === "/v1/services/bambu-printer/lease") {
      const leaseId = "lease-" + ++state.issued;
      state.held.add(leaseId);
      return Response.json({ serviceId, leaseId });
    }
    if (pathname === "/v1/ready") return Response.json({ ok: true, result: { ready: state.ready } });
    const match = /^\/v1\/leases\/(lease-\d+)\/release$/.exec(pathname);
    assert.ok(match, "unexpected supervisor operation");
    state.releases.push(match[1]);
    if (state.offline) throw new Error("Runtime unavailable");
    return Response.json({ released: state.held.delete(match[1]) });
  });
  return { store, state, rows };
}

test("a failed printer lease insert returns the exact new lease and retains the old one", async t => {
  const { store, state, rows } = fixture(t);
  await ensureBambuRuntime(store);
  store.db.exec("CREATE TRIGGER reject_insert BEFORE INSERT ON bambu_runtime_leases BEGIN SELECT RAISE(FAIL, 'test write failed'); END");
  await assert.rejects(ensureBambuRuntime(store), /test write failed/);
  assert.deepEqual(rows(), ["lease-1"]);
  assert.deepEqual([...state.held], ["lease-1"]);
  store.db.exec("DROP TRIGGER reject_insert");
  await ensureBambuRuntime(store);
  assert.deepEqual([...state.held], ["lease-3"]);
  await releaseIdleBambuRuntime(store);
  assert.deepEqual(rows(), []);
  assert.equal(state.held.size, 0);
});

test("printer cleanup retains unacknowledged leases and accepts a later tombstone", async t => {
  const { store, state, rows } = fixture(t);
  await ensureBambuRuntime(store);
  state.offline = true;
  await ensureBambuRuntime(store);
  assert.deepEqual(rows(), ["lease-1", "lease-2"]);
  await releaseIdleBambuRuntime(store);
  assert.deepEqual(rows(), ["lease-1", "lease-2"]);
  state.offline = false;
  state.held.delete("lease-1");
  await releaseIdleBambuRuntime(store);
  assert.deepEqual(rows(), []);
  assert.equal(state.held.size, 0);
});

test("printer readiness must confirm recovery before retaining a lease", async t => {
  const { store, state, rows } = fixture(t);
  state.ready = false;
  await assert.rejects(ensureBambuRuntime(store));
  assert.deepEqual(rows(), []);
  assert.equal(state.held.size, 0);
  state.ready = true;
  await ensureBambuRuntime(store);
  assert.deepEqual(rows(), ["lease-2"]);
});

test("failed readiness and release leave a retryable receipt without authorizing any work", async t => {
  const { store, state, rows } = fixture(t);
  state.ready = false;
  state.offline = true;
  await assert.rejects(ensureBambuRuntime(store), /recovery/);
  assert.deepEqual(rows(), ["lease-1"]);
  state.offline = false;
  await releaseIdleBambuRuntime(store);
  assert.deepEqual(rows(), []);
  assert.equal(state.held.size, 0);
});

test("idle cleanup does not discard an active job's lease or one being renewed", async t => {
  const { store, state, rows } = fixture(t);
  await ensureBambuRuntime(store);
  const active = t.mock.method(store, "active", () => [{ state: "preparing" }]);
  await releaseIdleBambuRuntime(store);
  assert.deepEqual(state.releases, []);
  active.mock.mockImplementation(() => []);
  const renewal = ensureBambuRuntime(store);
  await releaseIdleBambuRuntime(store);
  await renewal;
  assert.deepEqual(state.releases, ["lease-1"]);
  assert.deepEqual(rows(), ["lease-2"]);
  await releaseIdleBambuRuntime(store);
  assert.equal(state.held.size, 0);
});

test("concurrent printer starts only join within one store", async t => {
  const { store, state, rows } = fixture(t);
  const other = createStore(t);
  await Promise.all([ensureBambuRuntime(store), ensureBambuRuntime(store), ensureBambuRuntime(other)]);
  assert.equal(state.issued, 2);
  assert.equal(rows().length, 1);
  assert.equal(rows(other).length, 1);
  assert.notDeepEqual(rows(), rows(other));
  await Promise.all([releaseIdleBambuRuntime(store), releaseIdleBambuRuntime(other)]);
  assert.equal(state.held.size, 0);
});

async function freePort() {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test("Stop cancels printer recovery and a late reply cannot trigger a tick", { timeout: 8_000 }, async t => {
  environment(t);
  const actions = [];
  const first = Promise.withResolvers();
  let signal;
  t.mock.method(globalThis, "fetch", async (_input, options) => {
    const action = JSON.parse(options.body).action;
    actions.push(action);
    if (action === "recover") {
      signal = options.signal;
      await first.promise;
    }
    return Response.json({ ok: true, serials: [] });
  });
  const service = await startBambuService({
    adapter: { close: async () => actions.push("closed"), reap: async () => actions.push("reap") },
    argv: ["--port", String(await freePort())],
  });
  try {
    await delay(180);
    await service.stop();
  } finally { first.resolve(); }
  await delay(20);
  assert.deepEqual(actions, ["recover", "closed"]);
  assert.equal(signal.aborted, true);
});
