import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const source = readFileSync(new URL("./request-categories.ts", import.meta.url), "utf8");
const { requestCategory } = await import("data:text/javascript;base64," +
  Buffer.from(stripTypeScriptTypes(source)).toString("base64"));

test("request counts use fixed labels without identities, query contents or untrusted origin paths", () => {
  const local = "http://127.0.0.1:4141";
  for (const [path, expected] of [
    ["/api/clusters", "gardenList"], ["/api/chat-notifications?unread=1", "unread"],
    ["/api/chat-notifications?center=1", "notifications"], ["/api/auth/session", "session"],
    ["/api/gardens/secret/learn/status", "learnStatus"], ["/api/gardens/secret/links", "gardenLinks"],
    ["/api/gardens/secret", "gardenOther"], ["/api/private-secret", "apiOther"],
    ["/api/x/health?owner=secret", "health"], ["/api/voice/secret", "speech"],
    ["/gardens/secret?_rsc=secret", "router"], ["/_next/static/chunk.js", "pageOrAsset"],
  ]) {
    assert.equal(requestCategory(local, local + path, "GET"), expected);
    assert.equal(requestCategory(local, local + path, "POST"), "nonGet");
  }
  assert.equal(requestCategory(local, "http://127.0.0.1:41411/api/chat-sessions", "GET"), "external");
  assert.equal(requestCategory(local, "malformed address", "GET"), "external");
});
