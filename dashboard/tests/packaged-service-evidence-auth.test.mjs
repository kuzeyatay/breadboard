import assert from "node:assert/strict";
import test from "node:test";

import { authorizedPackagedServiceEvidenceRequest } from
  "../src/lib/runtime-v2/packaged-service-evidence-auth.ts";
import {
  PACKAGED_PROTECTED_READINESS_IDS,
  PACKAGED_SERVICE_EVIDENCE_DEFINITIONS,
  probePackagedServiceEvidenceReadiness,
} from "../src/lib/runtime-v2/packaged-service-evidence.ts";

test("protected probes require a held lease and return only bounded HTTP measurements", async (t) => {
  const keys = {
    cliproxy: "CLIPROXY_API_KEY", cad: "CAD_SERVICE_SECRET",
    colpali: "COLPALI_SERVICE_SECRET", humanizer: "HUMANIZER_SERVICE_SECRET",
  };
  assert.deepEqual([...PACKAGED_PROTECTED_READINESS_IDS].sort(), Object.keys(keys).sort());
  const env = { ...process.env };
  const previous = globalThis.__breadboardPackagedServiceEvidence;
  const leases = new Map();
  globalThis.__breadboardPackagedServiceEvidence = { leases, operations: new Map(), endpoints: null, recallActive: false };
  const endpoints = PACKAGED_SERVICE_EVIDENCE_DEFINITIONS.map(({ id }, index) => [id, `http://127.0.0.1:${41000 + index}`]);
  process.env.BREADBOARD_PACKAGED_SERVICE_EVIDENCE_ENDPOINTS = JSON.stringify(endpoints);
  t.after(() => {
    globalThis.__breadboardPackagedServiceEvidence = previous;
    for (const key of ["BREADBOARD_PACKAGED_SERVICE_EVIDENCE_ENDPOINTS", ...Object.values(keys)]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  const signal = new AbortController().signal;
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  await assert.rejects(probePackagedServiceEvidenceReadiness("dashboard", signal), /does not use/u);
  await assert.rejects(probePackagedServiceEvidenceReadiness("cad", signal), /not held/u);
  assert.equal(fetchMock.mock.callCount(), 0);
  for (const [id, key] of Object.entries(keys)) {
    leases.set(id, {});
    process.env[key] = "private-fixture-" + id;
    const path = id === "cliproxy" ? "/v1/models" : "/health";
    const upstreamBody = "private upstream response";
    fetchMock.mock.mockImplementation(async (url, init) => {
      assert.equal(url.href, Object.fromEntries(endpoints)[id] + path);
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.authorization, "Bearer private-fixture-" + id);
      assert.equal(init.headers["X-Breadboard-Readiness"], "1");
      return new Response(upstreamBody, { status: 401 });
    });
    assert.deepEqual(await probePackagedServiceEvidenceReadiness(id, signal), {
      path, httpStatus: 401, bytes: upstreamBody.length,
    });
  }
  fetchMock.mock.mockImplementation(async () => new Response(new Uint8Array(65_537)));
  await assert.rejects(probePackagedServiceEvidenceReadiness("cad", signal), /exceeds/u);
  delete process.env.CAD_SERVICE_SECRET;
  await assert.rejects(probePackagedServiceEvidenceReadiness("cad", signal), /credential is unavailable/u);
});

const TOKEN = "a".repeat(64);
const PORT = "42731";

function request({
  authorization = `Bearer ${TOKEN}`,
  host = `127.0.0.1:${PORT}`,
  url = "http://n/api/internal/runtime-service-evidence",
} = {}) {
  return new Request(url, { headers: { authorization, host } });
}

test("authorizes the canonical loopback Host used by a standalone Next request", () => {
  assert.equal(authorizedPackagedServiceEvidenceRequest(request(), TOKEN, PORT), true);
});

test("rejects a wrong token without weakening the timing-safe bearer boundary", () => {
  assert.equal(
    authorizedPackagedServiceEvidenceRequest(
      request({ authorization: `Bearer ${"b".repeat(64)}` }),
      TOKEN,
      PORT,
    ),
    false,
  );
  for (const authorization of ["", "Basic credentials", "Bearer short", "Bearer z".repeat(32)]) {
    assert.equal(
      authorizedPackagedServiceEvidenceRequest(request({ authorization }), TOKEN, PORT),
      false,
    );
  }
});

test("rejects noncanonical hosts, ports, protocols, and listener configuration", () => {
  for (const candidate of [
    request({ host: `localhost:${PORT}` }),
    request({ host: `[::1]:${PORT}` }),
    request({ host: "" }),
    request({ host: `127.0.0.1.evil:${PORT}` }),
    request({ host: "127.0.0.1:42732" }),
    request({ url: "https://n/api/internal/runtime-service-evidence" }),
  ]) {
    assert.equal(authorizedPackagedServiceEvidenceRequest(candidate, TOKEN, PORT), false);
  }
  for (const port of [undefined, "0", "042731", "65536", "not-a-port"]) {
    assert.equal(authorizedPackagedServiceEvidenceRequest(request(), TOKEN, port), false);
  }
  assert.equal(
    authorizedPackagedServiceEvidenceRequest(
      { url: "not an absolute URL", headers: request().headers },
      TOKEN,
      PORT,
    ),
    false,
  );
});
