import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createServiceSetupProfile, freshServiceSetupSession, installEvidenceService, serviceNeedsSetup } from "./service-evidence-setup.mjs";
import { MANDATORY_RUNTIME_SERVICE_IDS } from "../runtime-v2/mandatory-runtime-services.mjs";

test("the private setup client authenticates a fresh account and stops if one already exists", async (t) => {
  let registered = false;
  let settingsAttempts = 0;
  let password;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/register" && req.method === "POST") {
      if (registered) { res.writeHead(409); res.end("{}"); return; }
      registered = true;
      password = JSON.parse(body).password;
      res.writeHead(201); res.end('{"success":true}');
    } else if (req.url === "/api/auth/csrf") {
      res.setHeader("set-cookie", "csrf=fixture; Path=/; HttpOnly");
      res.end('{"csrfToken":"fixture"}');
    } else if (req.url === "/api/auth/callback/credentials" && req.method === "POST" &&
        new URLSearchParams(body).get("password") === password && new URLSearchParams(body).get("csrfToken") === "fixture" &&
        req.headers.cookie?.includes("csrf=fixture")) {
      res.setHeader("set-cookie", "session=fixture; Path=/; HttpOnly");
      res.writeHead(302, { location: "/dashboard" }); res.end();
    } else if (req.url === "/api/auth/session" && req.headers.cookie?.includes("session=fixture")) {
      res.end('{"user":{"name":"Service QA"}}');
    } else if (req.url === "/api/recall/settings" && req.method === "PATCH" &&
        req.headers.cookie?.includes("session=fixture")) {
      const settings = JSON.parse(body);
      assert.deepEqual(settings, { captureEnabled: false, autoStartCapture: false, captureAudio: false });
      if (++settingsAttempts === 1) {
        res.writeHead(503);
        res.end('{"code":"engine_unavailable"}');
        return;
      }
      res.end(JSON.stringify({ settings }));
    } else { res.writeHead(403); res.end("{}"); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const signal = new AbortController().signal;
  const session = await freshServiceSetupSession(origin, signal);
  try {
    assert.ok((await session.send("/api/auth/session")).user);
    assert.equal(settingsAttempts, 2);
    await assert.rejects(() => freshServiceSetupSession(origin, signal), /HTTP 409/u);
  } finally { await session.close(); }
});

test("a failed opt-out cannot authorize setup or prevent a later service from retrying", async t => {
  let registrations = 0, logins = 0, settingsAttempts = 0, password;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/register") {
      if (++registrations > 1) { res.writeHead(409); res.end("{}"); return; }
      password = JSON.parse(body).password;
      res.end('{"success":true}');
    } else if (req.url === "/api/auth/csrf") {
      res.end('{"csrfToken":"fixture"}');
    } else if (req.url === "/api/auth/callback/credentials" && password &&
        new URLSearchParams(body).get("password") === password) {
      logins++;
      res.setHeader("set-cookie", "session=fixture; Path=/; HttpOnly");
      res.end("{}");
    } else if (req.url === "/api/auth/session" && req.headers.cookie?.includes("session=fixture")) {
      res.end('{"user":{"name":"Service QA"}}');
    } else if (req.url === "/api/recall/settings" && req.method === "PATCH" &&
        req.headers.cookie?.includes("session=fixture")) {
      const settings = JSON.parse(body);
      assert.deepEqual(settings, { captureEnabled: false, autoStartCapture: false, captureAudio: false });
      if (++settingsAttempts <= 3) {
        res.writeHead(503);
        res.end('{"code":"engine_unavailable"}');
      } else {
        res.end(JSON.stringify({ settings }));
      }
    } else { res.writeHead(403); res.end("{}"); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const control = new AbortController();
  const profile = createServiceSetupProfile("http://127.0.0.1:" + server.address().port, control.signal);
  try {
    await assert.rejects(profile.open(), /HTTP 503/);
    const [first, second] = await Promise.all([profile.open(), profile.open()]);
    assert.equal(first, second);
    assert.equal(registrations, 1);
    assert.equal(logins, 2);
    assert.equal(settingsAttempts, 4);
    assert.ok((await first.send("/api/auth/session")).user);
    control.abort();
    await assert.rejects(profile.open(), { name: "AbortError" });
  } finally { await profile.close(); }
});

test("fresh installs finish only after the user-facing routes confirm completion", async () => {
  const ids = MANDATORY_RUNTIME_SERVICE_IDS.filter(serviceNeedsSetup);
  assert.equal(ids.length, 12);
  for (const id of ids) {
    const calls = [];
    let confirmed = false;
    const send = async (route, options) => {
      calls.push(route);
      if (route === "/api/optional-components" && !options) return { components: [{ id, installed: confirmed }] };
      if (route === "/api/optional-components" && options) {
        assert.deepEqual(options.data, { id, action: "install" });
        return { jobId: "one" };
      }
      if (route === "/api/optional-components?job=one") {
        const done = confirmed;
        confirmed = true;
        return { job: { jobId: "one", done, ok: done } };
      }
      if (route === "/api/music-producer/setup") {
        if (options) assert.deepEqual(options.data, { confirmDownloads: true });
        return { jobId: "one", state: options ? "queued" : "succeeded" };
      }
      if (route === "/api/comfyui") return { ok: true, comfyui: { setup: { phase: options ? "queued" : "installed" } } };
      if (route === "/api/recall/install") return { started: true };
      if (route === "/api/recall/status") return { status: { install: { installed: true } } };
      assert.equal(route, `/api/${id}/setup`);
      assert.deepEqual(options.data, { action: "install" });
      return { ok: true, result: { ok: true } };
    };
    await installEvidenceService(id, send, new AbortController().signal, 1);
    assert.ok(calls.length > 0);
  }
});

test("a missing payload or an interrupted installer cannot satisfy setup", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(installEvidenceService("cad", async (route, options) =>
    route.includes("?") ? { job: { jobId: "one", done: true, ok: true } } :
      options ? { jobId: "one" } : { components: [{ id: "cad", installed: false }] }, signal), /installed component/u);
  await assert.rejects(installEvidenceService("comfyui", async () => ({ ok: true, comfyui: { setup: { stalled: true } } }), signal), /stopped/u);
  await assert.rejects(installEvidenceService("stock-analyst", async () => ({ ok: true, result: { ok: false } }), signal), /setup failed/u);
});
