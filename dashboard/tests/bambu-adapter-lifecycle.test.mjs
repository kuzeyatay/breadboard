import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Use in-memory transports exclusively. No connection is opened and no
// hardware command is submitted, even when exercising a disconnected device.
const hook = registerHooks({ resolve(specifier, context, next) {
  const sources = {
    mqtt: "export default { connect() { return globalThis.__bambuFixture.connect(); } }",
    "basic-ftp": "export class Client { constructor() { return globalThis.__bambuFixture.transfers(); } }",
  };
  if (Object.hasOwn(sources, specifier)) {
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(sources[specifier]) };
  }
  return next(specifier, context);
} });
const { BambuLanAdapter } = await import("../scripts/bambu-lan-adapter.mjs?in-memory-transport");
hook.deregister();

const access = { host:"192.168.10.1", serial:"01P000000001", accessCode:"test1234", model:"P1S" };
function setup(t) {
  const clients = [], transfers = [];
  globalThis.__bambuFixture = {
    connect() {
      const client = Object.assign(new EventEmitter(), {
        closed: 0, connected: false,
        async endAsync() { this.closed++; this.connected = false; this.emit("close"); },
        subscribe() {},
        async publishAsync() {},
      });
      clients.push(client);
      return client;
    },
    transfers() {
      const gate = Promise.withResolvers();
      const transfer = {
        closed: false,
        trackProgress() {},
        access() { return gate.promise; },
        close() { this.closed = true; gate.reject(new Error("closed")); },
      };
      transfers.push(transfer);
      return transfer;
    },
  };
  const lan = new BambuLanAdapter();
  t.after(async () => {
    for (const transfer of transfers) transfer.close();
    for (const client of clients) client.emit("close");
    await lan.close();
    delete globalThis.__bambuFixture;
  });
  return { lan, clients, transfers };
}

async function startObservation(lan) {
  const result = lan.observe(access).then(() => "observed", error => error.code);
  await turn();
  const session = lan.sessions.get(access.serial);
  assert.equal(session.waiters.size, 1);
  return { result, session };
}

for (const reason of ["disconnect", "shutdown"]) {
  test("a printer status request settles promptly on " + reason, async t => {
    const { lan, clients } = setup(t);
    const { result, session } = await startObservation(lan);
    if (reason === "disconnect") clients[0].emit("close");
    else await lan.close();
    try {
      assert.equal(await Promise.race([result, delay(250, "stuck")]), "bambu_transport");
      assert.equal(session.waiters.size, 0);
    } finally {
      // Unstick an older implementation without waiting out the whole deadline.
      session.connected = true;
      session.telemetry = { stateObservedAt: new Date().toISOString() };
      for (const notify of session.waiters) notify();
    }
  });
}

test("a broken connection is replaced exactly once and late callbacks cannot reclaim it", async t => {
  const { lan, clients } = setup(t);
  const old = await lan.session(access);
  clients[0].emit("error", new Error("offline"));
  const [next, joined] = await Promise.all([lan.session(access), lan.session(access)]);
  assert.notEqual(next, old);
  assert.equal(next, joined);
  assert.equal(clients.length, 2);
  assert.equal(clients[0].closed, 1);
  clients[0].emit("connect");
  clients[0].emit("close");
  assert.equal(lan.sessions.get(access.serial), next);
  assert.equal(old.connected, false);
});

test("concurrent credential refreshes share one replacement and close the previous socket once", async t => {
  const { lan, clients } = setup(t);
  await lan.session(access);
  const changed = { ...access, accessCode: "changed1" };
  const [next, joined] = await Promise.all([lan.session(changed), lan.session(changed)]);
  assert.equal(next, joined);
  assert.equal(clients.length, 2);
  assert.equal(clients[0].closed, 1);
});

test("a closed adapter cannot create a session or reconnect after cleanup", async t => {
  const { lan, clients } = setup(t);
  await lan.session(access);
  await Promise.all([lan.close(), lan.close()]);
  await assert.rejects(lan.session(access), { code: "bambu_transport" });
  assert.equal(clients.length, 1);
  assert.equal(clients[0].closed, 1);
  assert.equal(lan.sessions.size, 0);
});

test("shutdown closes an interrupted transfer without reporting success or retrying", { timeout: 5000 }, async t => {
  const { lan, transfers } = setup(t);
  const localPath = fileURLToPath(import.meta.url);
  const bytes = await fs.readFile(localPath);
  const input = {
    localPath, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    remoteFilename: "bb_" + "0".repeat(32) + ".3mf", attemptId: "fixture",
  };
  const result = assert.rejects(lan.upload(access, input), { code: "bambu_transport" });
  const until = performance.now() + 2000;
  while (!transfers.length && performance.now() < until) await delay(5);
  assert.equal(transfers.length, 1);
  await lan.close();
  assert.equal(transfers[0].closed, true);
  await result;
  await assert.rejects(lan.upload(access, input), { code: "bambu_transport" });
  assert.equal(transfers.length, 1);
});
