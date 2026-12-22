import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CodingAgentApi, type CodingAgentScope } from "../src/main/coding-agent-api";
import { BreadboardUseBridge } from "../src/main/breadboard-use";
import type { TabManager } from "../src/main/tab-manager";

async function fixture(t: TestContext) {
  const approvals: CodingAgentScope[] = [];
  const released: string[] = [];
  const writes: Array<{ garden: string; name: string | null; contents: string }> = [];
  let user = "11";
  const api = new CodingAgentApi({
    approve: async scope => { approvals.push(scope); return scope.label !== "Declined"; },
    account: async () => ({
      id: user,
      gardenVideos: async (garden, options) => {
        assert.equal(garden, "power-systems");
        if (options.method === "GET") return Response.json({ jobs: [] });
        const body = JSON.parse(String(options.body));
        assert.equal(body.retainMedia, false);
        assert.equal(path.basename(body.originPath), "lecture.mp4");
        return Response.json({ job: { id: "local-video", analysis: body.analysis ?? "transcript" } }, { status: 202 });
      },
      gardenFiles: async (garden, options) => {
        assert.equal(garden, "power-systems");
        if (options.method === "GET") return Response.json({ canEdit: true, files: [] });
        const headers = new Headers(options.headers);
        assert.equal(headers.get("x-file-size"), "7");
        assert.equal(headers.get("x-file-import-key"), "lecture-1");
        writes.push({ garden, name: headers.get("x-file-path"), contents: await new Response(options.body).text() });
        return Response.json({ file: { path: "lecture.ts" } }, { status: 201 });
      },
    }),
    action: async (args, grant) => ({ args, owner: grant.id, origins: grant.origins }),
    release: async id => { released.push(id); },
  });
  const server = createServer((req, res) => {
    void api.handle(req, res, (server.address() as AddressInfo).port).then(handled => {
      if (!handled) { res.writeHead(404); res.end(); }
    }).catch(() => res.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    api.disconnect();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/coding-agent`;
  const call = (pathname: string, method: string, value?: unknown, token?: string, headers: Record<string, string> = {}) =>
    fetch(url + pathname, {
      method,
      headers: { ...(value === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  return { url, approvals, released, writes, call, setUser: (id: string) => { user = id; } };
}

test("local clients can pair, stream a Garden file, and revoke their own session", async t => {
  const { call, url, approvals, writes, released } = await fixture(t);
  assert.equal((await call("/actions", "POST", { action: "state" })).status, 401);
  const scope = { label: "Codex", origins: ["https://tue.video.yuja.com"], garden: "power-systems" };
  assert.equal((await call("/pair", "POST", scope, undefined, { origin: "https://example.test" })).status, 403);
  assert.equal(approvals.length, 0);
  const pair = await call("/pair", "POST", scope);
  assert.equal(pair.status, 201);
  const { token } = await pair.json() as { token: string };
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.deepEqual(approvals[0]?.origins, scope.origins);
  const state = await call("/actions", "POST", { action: "state" }, token);
  const { data } = await state.json() as { data: { owner: string; origins: string[] } };
  assert.deepEqual(data.origins, scope.origins);

  const upload = await fetch(url + "/garden/files", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream",
      "content-length": "7", "x-file-path": "lecture.ts", "x-file-import-key": "lecture-1" },
    body: "payload",
  });
  assert.equal(upload.status, 201);
  assert.deepEqual(await upload.json(), { file: { path: "lecture.ts" } });
  assert.deepEqual(writes, [{ garden: "power-systems", name: "lecture.ts", contents: "payload" }]);
  assert.equal((await call("/session", "DELETE", undefined, token)).status, 200);
  assert.deepEqual(released, [data.owner]);
  assert.equal((await call("/garden/files", "GET", undefined, token)).status, 401);
});

test("a local video links only from the approved folder and never sends bytes", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "breadboard-agent-video-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(path.join(root, "lecture.mp4"), "fixture");
  const { call } = await fixture(t);
  const grant = await call("/pair", "POST", {
    label: "Codex", garden: "power-systems", origins: ["https://example.test"], downloadDirectory: root,
  });
  assert.equal(grant.status, 201);
  const { token } = await grant.json() as { token: string };
  assert.equal((await call("/garden/videos", "POST", { filename: "../lecture.mp4" }, token)).status, 400);
  const link = await call("/garden/videos", "POST", { filename: "lecture.mp4" }, token);
  assert.equal(link.status, 202);
  assert.deepEqual(await link.json(), { job: { id: "local-video", analysis: "transcript" } });
  const withFrames = await call("/garden/videos", "POST", { filename: "lecture.mp4", analysis: "watch" }, token);
  assert.equal(withFrames.status, 202);
  assert.deepEqual(await withFrames.json(), { job: { id: "local-video", analysis: "watch" } });
  assert.equal((await call("/garden/videos", "POST", { filename: "lecture.mp4", analysis: "unknown" }, token)).status, 400);
});

test("declining pairing issues no grant, and account changes revoke an issued grant", async t => {
  const denied = await fixture(t);
  const response = await denied.call("/pair", "POST", { label: "Declined", app: true });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Pairing was declined or expired." });

  const allowed = await fixture(t);
  const grant = await allowed.call("/pair", "POST", { label: "Codex", app: true });
  const { token } = await grant.json() as { token: string };
  assert.equal((await allowed.call("/garden/files", "GET", undefined, token)).status, 403);
  allowed.setUser("12");
  assert.equal((await allowed.call("/actions", "POST", { action: "state" }, token)).status, 401);
  allowed.setUser("11");
  assert.equal((await allowed.call("/actions", "POST", { action: "state" }, token)).status, 401);
  assert.equal(allowed.released.length, 1);
});

test("the published desktop endpoint limits coding agents to their own approved tabs", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "breadboard-coding-api-"));
  const dashboard = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ user: { id: "11" } }));
  });
  await new Promise<void>(resolve => dashboard.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`;
  const app = { id: 1, getURL: () => base + "/terminal", session: { cookies: { get: async () => [] } } };
  let browserUrl = "";
  let owner = "";
  let muted = false;
  const contents = { id: 2, getURL: () => browserUrl, getTitle: () => "University videos", isLoading: () => false,
    isAudioMuted: () => muted, setAudioMuted: (value: boolean) => { muted = value; } };
  const tabs = {
    automationTabOwners: () => [],
    breadboardUseTargets: () => [
      { kind: "app", active: true, focusedWindow: true, chrome: app, contents: app },
      ...(owner ? [{ kind: "browser", automationOwner: owner, contents }] : []),
    ],
    openBreadboardUseBrowser: (_sender: unknown, url: string, run: string, startMuted: boolean) => {
      browserUrl = url;
      owner = run;
      muted = startMuted;
      return true;
    },
    closeAutomationTabs: (run: string) => { if (owner === run) owner = ""; },
  } as unknown as TabManager;
  const bridge = new BreadboardUseBridge({
    tabs, dataRoot: root, dashboardUrl: () => base,
    agentApi: { directory: root, approve: async () => true },
  });
  t.after(async () => {
    await bridge.close();
    dashboard.closeAllConnections();
    await new Promise<void>(resolve => dashboard.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  });
  await bridge.start();
  const { url } = JSON.parse(await readFile(path.join(root, "coding-agent-api.json"), "utf8")) as { url: string };
  const request = (route: string, body: unknown, token?: string) => fetch(url + route, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const site = "https://tue.video.yuja.com";
  const pair = await request("/pair", { label: "Codex", origins: [site] });
  assert.equal(pair.status, 201);
  const { token } = await pair.json() as { token: string };
  const action = (body: unknown) => request("/actions", body, token);
  assert.equal((await action({ action: "snapshot", targetId: 1 })).status, 400);
  assert.equal((await action({ action: "open", surface: "dashboard" })).status, 400);
  assert.equal((await action({ action: "open", surface: "browser", url: "https://example.test/" })).status, 400);
  assert.equal((await action({ action: "request_sign_in", url: "http://tue.video.yuja.com/sign-in" })).status, 403);
  assert.equal((await action({ action: "request_sign_in", url: "https://tue.video.yuja.com.example.test/sign-in" })).status, 403);
  const credentialsInUrl = await action({ action: "request_sign_in", url: "https://dummy:dummy@tue.video.yuja.com/sign-in" });
  assert.ok(credentialsInUrl.status === 400 || credentialsInUrl.status === 403);
  const opened = await action({ action: "open", surface: "browser", url: site });
  const result = await opened.json() as { data: { targets: Array<{ targetId: number; muted: boolean }> } };
  assert.deepEqual(result.data.targets.map(target => target.targetId), [2]);
  assert.equal(result.data.targets[0]?.muted, true);
  assert.deepEqual(await (await action({ action: "set_muted", targetId: 2, muted: false })).json(), { data: { muted: false } });
  browserUrl = "https://example.test/redirect";
  const redirected = await action({ action: "state" });
  assert.deepEqual(await redirected.json(), { data: { targets: [] } });
  const released = await fetch(url + "/session", { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
  assert.equal(released.status, 200);
  assert.equal(owner, "");
});
