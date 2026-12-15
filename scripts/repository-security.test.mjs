import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { historyScanOptions, unsafeTrackedPath } from "./check-repository-security.mjs";

test("exact moves still check protected paths and edited moves scan the entire new file", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-security-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const commit = message => {
    git("add", "--force", "--all");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "--quiet", "--no-gpg-sign", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  write("original.txt", "unchanged content\n");
  write("before.txt", "retained first line\nretained second line\nold ending\n");
  const base = commit("before");
  git("mv", "original.txt", ".env.local");
  git("mv", "before.txt", "after.txt");
  write("after.txt", "retained first line\nretained second line\nnew ending\n");
  write("created.txt", "new file content\n");
  const history = historyScanOptions(base, commit("after"));
  const paths = git("log", ...history.paths).split(/\r?\n/);
  assert.deepEqual(paths.filter(unsafeTrackedPath), [".env.local"]);
  const patch = git("log", "--format=", "--patch", ...history.content);
  assert.match(patch, /rename to \.env\.local/);
  assert.doesNotMatch(patch, /^\+unchanged content/m);
  for (const line of ["retained first line", "retained second line", "new ending", "new file content"]) {
    assert.ok(patch.split(/\r?\n/).includes("+" + line), line);
  }
});

test("runtime state and generated builds cannot enter the index", () => {
  for (const file of ["UI-TARS/sessions/owned-processes.json", "ui-tars/sessions/owned-processes.json", "stirling-pdf/engine/.env",
    "dashboard/undefined/cliproxy.key", "dashboard/db/brain.db", "gbrain/pglite/base/1/123",
    "vendor/DeepTutor/web/.next-deeptutor/server/server-reference-manifest.json", "dashboard/.env.local",
    "cliproxy/api-key", "cliproxy/config.yaml", "cliproxy/auth/account.json", "dashboard/postiz/credentials.json",
    ".claude/settings.local.json", "quartz/content/private.md", "new-package/.env.production",
    "audits/local-account-data.json", "qa/answer-quality/candidates.json"]) {
    assert.equal(unsafeTrackedPath(file), true, file);
  }
  for (const file of [".env.example", "dashboard/.env.example", "dashboard/src/app/api/build/route.ts",
    "vendor/stirling-pdf/frontend/editor/.env", "vendor/codex/codex-rs/http-client/tests/fixtures/test-ca.pem"]) {
    assert.equal(unsafeTrackedPath(file), false, file);
  }
});

test("both Openverse copies search without exposing or sending credentials", async () => {
  const files = ["../dashboard/public/vvveb-editor/libs/media/openverse.js", "../vendor/Vvvebjs/libs/media/openverse.js"];
  const sources = files.map(file => fs.readFileSync(new URL(file, import.meta.url), "utf8"));
  assert.equal(sources[0], sources[1]);
  for (const source of sources) {
    const requests = [];
    const response = { results: [{ title: "Public image" }] };
    const context = vm.createContext({
      window: { addEventListener() {} },
      fetch: async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => response }; },
      console, displayToast() { assert.fail("search failed"); },
    });
    vm.runInContext(source + "\nglobalThis.searchClient = new OpenVerse();", context);
    let received;
    await context.searchClient.getResults(data => { received = data; });
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /^https:\/\/api\.openverse\.org\/v1\/images\//);
    assert.equal(requests[0].options.headers.Authorization, undefined);
    assert.equal(context.searchClient.key, undefined);
    assert.equal(context.searchClient.accessToken, undefined);
    assert.equal(received, response);
  }
});
