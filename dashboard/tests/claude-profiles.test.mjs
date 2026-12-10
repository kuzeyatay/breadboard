import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addProfile, claudeRoot, preferProfile, profileRows, profileStore, rememberProfile, restProfile, servingProfile } from "../scripts/claude-profiles.mjs";
import { resumeOptions } from "../scripts/claude-accounts-cli.mjs";
import { validateManagedSetupRequest } from "../scripts/runtime-v2-managed-setup-executor.mjs";

test("new logins become preferred, quota rests are shared, and the preferred login returns after reset", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bb-claude-profiles-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const status = id => ({ loggedIn: true, email: id === "default" ? "one@example.test" : "two@example.test" });
  const named = await addProfile(root, () => {}, status);
  assert.equal(servingProfile(root), named);
  const reset = Date.now() + 300000;
  restProfile(root, named, reset);
  assert.equal(servingProfile(root, reset - 1), "default");
  assert.equal(servingProfile(root, reset), named);
  assert.equal(profileRows(root)[0].id, named);
  restProfile(root, "default", reset);
  assert.equal(servingProfile(root, reset - 1), null);
  preferProfile(root, "default");
  assert.equal(servingProfile(root, reset), "default");
  rememberProfile(root, "default", { loggedIn: false });
  assert.equal(servingProfile(root, reset), named);
  assert.throws(() => preferProfile(root, "default"), /signed out/);
});

test("cancelled and repeated logins leave the existing account and its profile directory intact", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bb-claude-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const status = () => ({ loggedIn: true, email: "one@example.test" });
  assert.equal(await addProfile(root, () => {}, status), "default");
  await assert.rejects(addProfile(root, () => { throw Error("cancelled"); }, status), /cancelled/);
  assert.deepEqual(profileRows(root).map(row => row.id), ["default"]);
  assert.deepEqual(readdirSync(profileStore(root)).sort(), ["default.json", "preferred.json"]);
});

test("the account worker accepts only profile IDs and only for targeted account commands", () => {
  const command = { protocolVersion: 1, operation: "claude-code", action: "logout", profile: "default" };
  assert.deepEqual(validateManagedSetupRequest(command), command);
  for (const patch of [{ profile: "../another" }, { action: "remove" }, { operation: "comfyui" }]) {
    assert.throws(() => validateManagedSetupRequest({ ...command, ...patch }), /invalid/);
  }
});

test("resume preserves permission, model and tool settings without submitting the original prompt twice", () => {
  const help = "  -p, --print                     Print response\n  --model <model>                 Model\n  --tools <tools...>              Tools\n  --permission-mode <mode>        Mode\n  -r, --resume [session]          Resume";
  assert.deepEqual(resumeOptions(["-p", "run once", "--model", "sonnet", "-r", "old", "--permission-mode", "plan", "--tools", ""], help),
    ["-p", "--model", "sonnet", "--permission-mode", "plan", "--tools", ""]);
  assert.throws(() => resumeOptions(["--new-permission-mode", "read-only"], help), /unrecognized/);
});

test("a folder re-signed to another subscription is not offered as its old account", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bb-claude-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stale = "12345678-1234-4123-8123-123456789abc";
  const twin = "87654321-4321-4321-8321-cba987654321";
  const record = email => JSON.stringify({ oauthAccount: { emailAddress: email, accountUuid: "uuid-" + email } });
  writeFileSync(path.join(root, ".claude.json"), record("one@example.test"));
  rememberProfile(root, "default", { loggedIn: true, email: "one@example.test" });
  for (const [id, recorded] of [[stale, "one@example.test"], [twin, "two@example.test"]]) {
    mkdirSync(path.join(profileStore(root), id), { recursive: true });
    writeFileSync(path.join(profileStore(root), id, ".claude.json"), record("two@example.test"));
    rememberProfile(root, id, { loggedIn: true, email: recorded });
  }
  // The stale record used to hide the real one@ folder and offer two@ twice.
  const rows = profileRows(root);
  assert.deepEqual(rows.map(row => row.email).sort(), ["one@example.test", "two@example.test"]);
  assert.ok(rows.some(row => row.id === "default"));
});

test("a Claude running on one pooled account still resolves the whole pool", () => {
  const root = path.resolve(os.tmpdir(), "bb-pool");
  const folder = path.join(root, ".breadboard", "accounts", "12345678-1234-4123-8123-123456789abc");
  assert.equal(claudeRoot({ CLAUDE_CONFIG_DIR: folder }), root);
  assert.equal(claudeRoot({ CLAUDE_CONFIG_DIR: root }), root);
});
