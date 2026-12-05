import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { DATA_LOCATION_FILE, DATA_MIGRATION_LOCK, writeDataLocation } from "../src/main/data-location";
import { BULK_LOCATION_FILE, writeBulkLocation } from "../src/main/bulk-location";
import { DATA_ROOT_VERSION_FILE } from "../src/main/data-root-version";
import { defaultPersistentConfig } from "../src/main/runtime-config";
import { openStartupStorage } from "../src/main/startup-storage";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-startup-storage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, "profile");
  fs.mkdirSync(userDataDir);
  return { isPackaged: true, forceDev: false, userDataDir, electronResourcesPath: path.join(root, "program"), moduleDir: __dirname };
}

test("Retry reopens the configured data volume without creating another workspace", async t => {
  const input = fixture(t);
  const dataRoot = path.join(path.dirname(input.userDataDir), "external");
  const previousDataRoot = path.join(input.userDataDir, "Data");
  const preference = { version: 1, dataRoot, previousDataRoot, verifiedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(input.userDataDir, DATA_LOCATION_FILE), Buffer.from("\ufeff" + JSON.stringify(preference), "utf16le"));
  let attempts = 0;
  const storage = await openStartupStorage(input, "0.1.0", async failure => {
    assert.equal(++attempts, 1);
    assert.equal(failure.title, "Breadboard storage");
    assert.ok(failure.detail.includes(dataRoot));
    fs.mkdirSync(dataRoot);
    return true;
  });
  assert.equal(attempts, 1);
  assert.ok(storage?.kind === "ready");
  assert.equal(storage.paths.dataRoot, dataRoot);
  assert.equal(fs.existsSync(previousDataRoot), false);
});

test("quitting during migration leaves the lock and data untouched", async t => {
  const input = fixture(t);
  const lock = path.join(input.userDataDir, DATA_MIGRATION_LOCK);
  fs.writeFileSync(lock, "in progress");
  assert.equal(await openStartupStorage(input, "0.1.0", async failure => {
    assert.match(failure.detail, /migration/);
    return false;
  }), null);
  assert.deepEqual(fs.readdirSync(input.userDataDir), [DATA_MIGRATION_LOCK]);
  assert.equal(fs.readFileSync(lock, "utf8"), "in progress");
});

test("reused Windows process IDs cannot block saving either storage preference", t => {
  const { userDataDir } = fixture(t);
  const dataRoot = path.join(path.dirname(userDataDir), "relocated");
  const bulkRoot = path.join(path.dirname(userDataDir), "large-files");
  const previousDataRoot = path.join(userDataDir, "Data");
  for (const dir of [dataRoot, bulkRoot, previousDataRoot]) fs.mkdirSync(dir);
  for (const name of [DATA_LOCATION_FILE, BULK_LOCATION_FILE]) {
    fs.writeFileSync(path.join(userDataDir, name + "." + process.pid + ".tmp"), "interrupted older process");
  }
  const verifiedAt = new Date().toISOString();
  writeDataLocation(userDataDir, { version: 1, dataRoot, previousDataRoot, verifiedAt });
  writeBulkLocation(userDataDir, { version: 1, bulkRoot, verifiedAt }, [dataRoot]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(userDataDir, DATA_LOCATION_FILE), "utf8")).dataRoot, dataRoot);
  assert.equal(JSON.parse(fs.readFileSync(path.join(userDataDir, BULK_LOCATION_FILE), "utf8")).bulkRoot, bulkRoot);
});

test("a newer data root is refused before writing files or creating directories", async t => {
  const input = fixture(t);
  const root = path.join(input.userDataDir, "Data");
  fs.mkdirSync(root);
  const marker = Buffer.from('\ufeff{"version":"2.0.0"}', "utf16le");
  fs.writeFileSync(path.join(root, DATA_ROOT_VERSION_FILE), marker);
  assert.deepEqual(await openStartupStorage(input, "1.0.0", async () => assert.fail()), {
    kind: "newer", dataRoot: root, version: "2.0.0",
  });
  assert.deepEqual(fs.readdirSync(root), [DATA_ROOT_VERSION_FILE]);
  assert.deepEqual(fs.readFileSync(path.join(root, DATA_ROOT_VERSION_FILE)), marker);
});

test("startup preserves damaged settings on Quit and reads repaired settings on Retry", async t => {
  const input = fixture(t);
  const configDir = path.join(input.userDataDir, "Data", "config");
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, "desktop-config.json");
  const damaged = '{"nextAuthSecret":"private-fixture",';
  fs.writeFileSync(file, damaged);
  assert.equal(await openStartupStorage(input, "1.0.0", async failure => {
    assert.equal(failure.title, "Breadboard settings");
    assert.ok(failure.detail.includes(file));
    assert.ok(!failure.detail.includes("private-fixture"));
    return false;
  }), null);
  assert.equal(fs.readFileSync(file, "utf8"), damaged);
  const repaired = defaultPersistentConfig();
  let attempts = 0;
  const storage = await openStartupStorage(input, "1.0.0", async () => {
    assert.equal(++attempts, 1);
    fs.writeFileSync(file, JSON.stringify(repaired));
    return true;
  });
  assert.ok(storage?.kind === "ready");
  assert.deepEqual(storage.config, repaired);
});
