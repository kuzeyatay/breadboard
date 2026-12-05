import assert from "node:assert/strict";
import test from "node:test";
import {
  acquirePackagedServiceEvidenceLease,
  packagedServiceEvidenceHeldServiceIds,
  releasePackagedServiceEvidenceLease,
} from "../src/lib/runtime-v2/packaged-service-evidence.ts";

for (const serviceId of ["cad", "recall"]) {
  for (const fault of ["unavailable", "cancelled"]) {
    test(`${serviceId} releases a new activation if the status read is ${fault}`, async (t) => {
      const fixtureEnv = {
        BREADBOARD_SUPERVISOR_CONTROL_URL: "http://127.0.0.1:1",
        BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "0123456789abcdef0123456789abcdef",
        RECALL_RUNTIME_MANAGED: "1",
      };
      for (const [key, value] of Object.entries(fixtureEnv)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
          if (previous === undefined) delete process.env[key];
          else process.env[key] = previous;
        });
      }
      const controller = new AbortController();
      const transitions = [];
      let inject = true;
      t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        assert.equal(url.origin, fixtureEnv.BREADBOARD_SUPERVISOR_CONTROL_URL);
        if (url.pathname === "/v1/status") {
          if (inject && fault === "unavailable") throw new Error("status unavailable");
          if (inject) controller.abort();
          return Response.json({ services: [{ id: serviceId, state: "healthy" }] });
        }
        if (url.pathname === "/v1/services/recall/reconcile") {
          const { desiredState } = JSON.parse(init.body);
          transitions.push(desiredState);
          return Response.json({ protocolVersion: 1, ok: true, serviceId, desiredState,
            serviceState: desiredState === "running" ? "healthy" : "stopped" });
        }
        if (url.pathname.endsWith("/lease-contract")) {
          return Response.json({ protocolVersion: 1, serviceId, acquireTimeoutMs: 250_000 });
        }
        if (url.pathname.endsWith("/lease")) {
          transitions.push("running");
          return Response.json({ serviceId, leaseId: "fixture-lease-1" });
        }
        assert.equal(url.pathname, "/v1/leases/fixture-lease-1/release");
        transitions.push("stopped");
        return Response.json({ released: true });
      });
      try {
        await assert.rejects(acquirePackagedServiceEvidenceLease(serviceId, controller.signal),
          fault === "cancelled" ? { name: "AbortError" } : /Runtime control transport failed/);
        assert.deepEqual(transitions, ["running", "stopped"]);
        assert.ok(!packagedServiceEvidenceHeldServiceIds().includes(serviceId));
        inject = false;
        assert.equal((await acquirePackagedServiceEvidenceLease(serviceId)).acquired, true);
      } finally {
        inject = false;
        if (packagedServiceEvidenceHeldServiceIds().includes(serviceId)) {
          await releasePackagedServiceEvidenceLease(serviceId);
        }
      }
    });
  }
}
