import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  defaultPersistentConfig,
  loadOrCreatePersistentConfig,
  validatePersistentConfig,
  savePersistentConfig,
  redactSecrets,
  redactedConfigSummary,
  redactedPersistentConfigSummary,
  atomicWriteFile,
} from "../src/main/runtime-config";

test("defaults generate strong distinct secrets", () => {
  const a = defaultPersistentConfig();
  const b = defaultPersistentConfig();
  assert.ok(a.nextAuthSecret.length >= 32);
  assert.notEqual(a.nextAuthSecret, b.nextAuthSecret);
  assert.ok(a.hermesSessionToken.length >= 32);
  assert.ok(a.hermesToolSecret.length >= 32);
  assert.ok(a.hermesCapabilitySecret.length >= 32);
  assert.notEqual(a.hermesSessionToken, b.hermesSessionToken);
  assert.notEqual(a.hermesCapabilitySecret, b.hermesCapabilitySecret);
  assert.equal(a.scriberrEnabled, true);
  assert.equal(a.comfyUiMode, "managed");
  assert.equal(a.comfyUiExternalUrl, null);
  assert.equal(a.scriberrUsername, "breadboard");
  assert.ok(a.scriberrPassword.length >= 24);
  assert.notEqual(a.scriberrPassword, b.scriberrPassword);
});

test("load-or-create persists and reloads the same config", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cfg-"));
  const created = loadOrCreatePersistentConfig(dir);
  const reloaded = loadOrCreatePersistentConfig(dir);
  assert.deepEqual(created, reloaded);
});

test("validation rejects missing secrets and unsupported versions", () => {
  assert.throws(() => validatePersistentConfig(null));
  assert.throws(() => validatePersistentConfig({ version: 2 }));
  const valid = defaultPersistentConfig();
  assert.throws(() => validatePersistentConfig({ ...valid, version: 3 }));
  assert.deepEqual(validatePersistentConfig({ ...valid }), valid);
});

test("settings saved by Windows editors preserve the original installation", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const current = defaultPersistentConfig();
  const text = JSON.stringify(current);
  const file = path.join(dir, "desktop-config.json");
  for (const bytes of [
    Buffer.from("\ufeff" + text),
    Buffer.from("\ufeff" + text, "utf16le"),
    Buffer.from("\ufeff" + text, "utf16le").swap16(),
  ]) {
    fs.writeFileSync(file, bytes);
    assert.deepEqual(loadOrCreatePersistentConfig(dir), current);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), current);
  }
});

test("damaged settings are preserved and parser errors omit their contents", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-settings-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "desktop-config.json");
  const broken = '{"nextAuthSecret":"private-fixture",';
  fs.writeFileSync(file, broken);
  assert.throws(() => loadOrCreatePersistentConfig(dir), (error: Error) =>
    error.message.includes("valid JSON") && !error.message.includes("private-fixture"));
  assert.equal(fs.readFileSync(file, "utf8"), broken);
});

test("settings fit the native byte limit or keep the last readable file", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-settings-size-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "desktop-config.json");
  const config = { ...defaultPersistentConfig(), migratedFrom: "" };
  const limit = 64 * 1024;
  config.migratedFrom = "a".repeat(limit - Buffer.byteLength(JSON.stringify(config)));
  savePersistentConfig(dir, config);
  const exact = fs.readFileSync(file);
  assert.equal(exact.length, limit);
  assert.deepEqual(loadOrCreatePersistentConfig(dir), config);
  config.migratedFrom += "b";
  assert.throws(() => savePersistentConfig(dir, config), /size limit/);
  assert.deepEqual(fs.readFileSync(file), exact);
  fs.writeFileSync(file, Buffer.from("\ufeff" + exact.toString("utf8"), "utf16le"));
  assert.deepEqual(loadOrCreatePersistentConfig(dir), JSON.parse(exact.toString("utf8")));
  assert.deepEqual(fs.readFileSync(file), exact);
});

test("version 1 configs migrate their runtime secrets to Hermes", () => {
  const current = defaultPersistentConfig();
  const legacyPrefix = ["open", "harness"].join("");
  const legacyToolSecret = "t".repeat(48);
  const legacyCapabilitySecret = "c".repeat(48);
  const legacy = {
    ...current,
    version: 1,
    hermesToolSecret: undefined,
    hermesCapabilitySecret: undefined,
    [`${legacyPrefix}ToolSecret`]: legacyToolSecret,
    [`${legacyPrefix}CapabilitySecret`]: legacyCapabilitySecret,
  };
  const migrated = validatePersistentConfig(legacy);
  assert.equal(migrated.version, 2);
  assert.equal(migrated.hermesToolSecret, legacyToolSecret);
  assert.equal(migrated.hermesCapabilitySecret, legacyCapabilitySecret);
});

test("ComfyUI desktop configuration is closed and external URLs are credential-free", () => {
  const current = defaultPersistentConfig();
  assert.equal(
    validatePersistentConfig({
      ...current,
      comfyUiMode: "external",
      comfyUiExternalUrl: "http://127.0.0.1:8188/",
    }).comfyUiExternalUrl,
    "http://127.0.0.1:8188",
  );
  assert.throws(() =>
    validatePersistentConfig({
      ...current,
      comfyUiMode: "external",
      comfyUiExternalUrl: null,
    }),
  );
  assert.throws(() =>
    validatePersistentConfig({
      ...current,
      comfyUiMode: "external",
      comfyUiExternalUrl: "http://user:secret@127.0.0.1:8188",
    }),
  );
  assert.throws(() =>
    validatePersistentConfig({ ...current, comfyUiMode: "ambient" }),
  );
  for (const suffix of ["/?", "/#", "/foo@bar", "/\u0085", "/" + "é".repeat(450)]) {
    assert.throws(() => validatePersistentConfig({ ...current, comfyUiExternalUrl: "http://localhost" + suffix }), /comfyUiExternalUrl/);
  }
  assert.equal(validatePersistentConfig({ ...current, comfyUiExternalUrl: "HTTP://LOCALHOST:8188/" }).comfyUiExternalUrl, "http://localhost:8188");
});

test("native-incompatible credentials identify the field and preserve existing settings", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-settings-credential-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "desktop-config.json");
  const current = defaultPersistentConfig();
  for (const key of ["nextAuthSecret", "gbrainAdapterSecret", "hermesSessionToken", "hermesToolSecret", "hermesCapabilitySecret", "scriberrPassword"]) {
    for (const invalid of ["short-private", "z".repeat(1025), " ".padEnd(32, "z"), "é".repeat(32)]) {
      const original = JSON.stringify({ ...current, [key]: invalid });
      fs.writeFileSync(file, original);
      assert.throws(() => loadOrCreatePersistentConfig(dir), (e: Error) => e.message.includes(key) && !e.message.includes(invalid));
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
    for (const size of [32, 1024]) {
      assert.doesNotThrow(() => validatePersistentConfig({ ...current, [key]: "~".repeat(size) }));
    }
  }
  assert.throws(() => validatePersistentConfig({ ...current, scriberrUsername: "x\u0085x" }), /scriberrUsername/);
  assert.throws(() => validatePersistentConfig({ ...current, scriberrUsername: "é".repeat(129) }), /scriberrUsername/);
  assert.equal(validatePersistentConfig({ ...current, scriberrUsername: "猫" }).scriberrUsername, "猫");
  assert.doesNotThrow(() => validatePersistentConfig({ ...current, scriberrEnabled: false, scriberrPassword: "external-accounts-are-independent" }));
});

test("save uses atomic replace and keeps file valid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cfg-"));
  const config = loadOrCreatePersistentConfig(dir);
  config.scriberrEnabled = true;
  savePersistentConfig(dir, config);
  const reloaded = loadOrCreatePersistentConfig(dir);
  assert.equal(reloaded.scriberrEnabled, true);
  // No temp files left behind.
  const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"));
  assert.equal(leftovers.length, 0);
});

test("atomicWriteFile replaces content wholly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-aw-"));
  const file = path.join(dir, "x.json");
  atomicWriteFile(file, "first");
  atomicWriteFile(file, "second");
  assert.equal(fs.readFileSync(file, "utf8"), "second");
});

test("Windows readers briefly locking a settings file do not lose saves or expose partial data", { skip: process.platform !== "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-sharing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "settings.json");
  atomicWriteFile(file, "previous");
  const native = require("node:fs") as typeof fs;
  const rename = native.renameSync;
  let failures = 2;
  let expected = "previous";
  t.mock.method(native, "renameSync", (from: string, to: string) => {
    if (to === file && failures-- > 0) {
      assert.equal(fs.readFileSync(file, "utf8"), expected);
      throw Object.assign(new Error("Sharing violation"), { code: "EPERM" });
    }
    rename(from, to);
  });
  atomicWriteFile(file, "complete");
  assert.equal(fs.readFileSync(file, "utf8"), "complete");
  failures = Infinity;
  expected = "complete";
  assert.throws(() => atomicWriteFile(file, "blocked"), { code: "EPERM" });
  assert.equal(fs.readFileSync(file, "utf8"), expected);
  assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
});

test("log redaction removes every secret", () => {
  const config = defaultPersistentConfig();
  const line = `n=${config.nextAuthSecret} c=${config.hermesCapabilitySecret} hs=${config.hermesSessionToken} ht=${config.hermesToolSecret} scriberr=${config.scriberrPassword}`;
  const clean = redactSecrets(line, config);
  assert.ok(!clean.includes(config.nextAuthSecret));
  assert.ok(!clean.includes(config.hermesCapabilitySecret));
  assert.ok(!clean.includes(config.hermesSessionToken));
  assert.ok(!clean.includes(config.hermesToolSecret));
  assert.ok(!clean.includes(config.scriberrPassword));
  assert.ok(clean.includes("[redacted]"));
});

test("diagnostics summary exposes no secret values", () => {
  const persistent = defaultPersistentConfig();
  const persistentSummary = JSON.stringify(
    redactedPersistentConfigSummary(persistent),
  );
  const summary = JSON.stringify(
    redactedConfigSummary({
      persistent,
      ports: {
        dashboard: 3000,
        chatmock: 8765,
        hermes: 9119,
        postiz: 4007,
        quartz: 8081,
        quartzWs: 3001,
      },
    }),
  );
  assert.ok(!summary.includes(persistent.nextAuthSecret));
  assert.ok(!summary.includes(persistent.hermesCapabilitySecret));
  assert.ok(!summary.includes(persistent.hermesSessionToken));
  assert.ok(!summary.includes(persistent.hermesToolSecret));
  assert.ok(!summary.includes(persistent.scriberrPassword));
  assert.ok(!summary.includes('"hermes":9119'));
  assert.ok(!persistentSummary.includes(persistent.nextAuthSecret));
  assert.ok(!persistentSummary.includes(persistent.hermesCapabilitySecret));
  assert.ok(!persistentSummary.includes(persistent.hermesSessionToken));
  assert.ok(!persistentSummary.includes(persistent.hermesToolSecret));
  assert.ok(!persistentSummary.includes(persistent.scriberrPassword));
  assert.ok(!persistentSummary.includes('"ports"'));
});
