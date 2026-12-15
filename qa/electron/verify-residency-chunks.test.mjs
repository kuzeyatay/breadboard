import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { verifyResidencyChunks } from "./verify-residency-chunks.mjs";
import { checkServerChunks } from "../../desktop/scripts/dashboard-server-chunks.mjs";

function fixture(t) {
  const parent = realpathSync.native(tmpdir());
  const output = mkdtempSync(join(parent, "breadboard-chunks-"));
  t.after(() => {
    assert.equal(realpathSync.native(output), output);
    assert.equal(dirname(output), parent);
    rmSync(output, { recursive: true, maxRetries: 3 });
  });
  const put = (file, value = "module") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  const packaged = join(output, "standalone", ".next-desktop");
  put(join(output, "breadboard-build-manifest.json"), JSON.stringify({ fingerprint: "a".repeat(64) }));
  for (const root of [output, packaged]) {
    put(join(root, "BUILD_ID"), "same");
    put(join(root, "server/chunks/app.js"));
    put(join(root, "server/chunks/ssr/component.js"));
  }
  return { output, packaged, put };
}

const names = ["src_lib_0.pemou._.js", "[root-of-the-server]__0.dbm2b._.js",
    "[root-of-the-server]__05of.db._.js", "[root-of-the-server]__0.mdd~9._.js",
    "[root-of-the-server]__0u.mdor._.js", "ssr/[root-of-the-server]__0p0m.db._.js"];
const generated = file => "module.exports=[101,e=>{}];\n\n//# sourceMappingURL=" +
  encodeURIComponent(basename(file)) + ".map\n";
const stage = output => checkServerChunks(output, ".next-desktop", { stageMissing: true });

test("standalone coverage includes nested JavaScript and verifies all six historical false exclusions", t => {
  const { output, packaged, put } = fixture(t);
  for (const name of names) put(join(output, "server/chunks", name));
  assert.throws(() => verifyResidencyChunks(output), /Missing 6 compiled/);
  for (const name of names) put(join(packaged, "server/chunks", name));
  const result = verifyResidencyChunks(output);
  assert.equal(result.javascript, 8);
  assert.equal(result.nested, 2);
  assert.equal(result.extensionMatchesChecked, 6);
  put(join(packaged, "server/chunks", names[0]), "spoof!");
  assert.throws(() => verifyResidencyChunks(output), /Mismatched server chunk/);
});

test("production stages only missing compiled modules, including SSR, and is idempotent", t => {
  const { output, packaged, put } = fixture(t);
  for (const name of names) put(join(output, "server/chunks", name), generated(name));
  put(join(output, "server/chunks", "private.db"), "ignored");
  assert.throws(() => verifyResidencyChunks(output), /Missing 6/);
  assert.equal(stage(output).staged, 6);
  for (const name of names) assert.equal(readFileSync(join(packaged, "server/chunks", name), "utf8"), generated(name));
  assert(!existsSync(join(packaged, "server/chunks", "private.db")));
  assert.equal(stage(output).staged, 0);
  assert.equal(verifyResidencyChunks(output).extensionMatchesChecked, 6);
  put(join(packaged, "server/chunks", names[0]), "invalid");
  assert.throws(() => stage(output), /Mismatched/);
  assert.equal(readFileSync(join(packaged, "server/chunks", names[0]), "utf8"), "invalid");
});

test("an invalid module, different build or indirect path fails before staging", t => {
  for (const fault of ["name", "body", "map", "link", "directory", "build", "extra"]) {
    const { output, packaged, put } = fixture(t);
    const source = join(output, "server/chunks"), dest = join(packaged, "server/chunks");
    const name = names[0];
    put(join(source, name), generated(name));
    if (fault === "name") put(join(source, "z.db._.js"), generated("z.db._.js"));
    if (fault === "body") put(join(source, names[2]), "module.exports=[];");
    if (fault === "map") put(join(source, names[2]), generated(names[1]));
    if (fault === "link") linkSync(join(source, name), join(output, "unrelated"));
    if (fault === "directory") symlinkSync(source, join(dest, "redirect"), "junction");
    if (fault === "build") put(join(packaged, "BUILD_ID"), "other");
    if (fault === "extra") put(join(dest, "extra.js"));
    assert.throws(() => stage(output), /Unexpected|indirect|Different/, fault);
    assert(!existsSync(join(dest, name)), fault);
  }
});

test("matching counts cannot conceal renamed chunks or a different build", t => {
  const { output, packaged, put } = fixture(t);
  put(join(output, "server/chunks/ssr/expected.js"));
  put(join(packaged, "server/chunks/ssr/other.js"));
  assert.throws(() => verifyResidencyChunks(output), /Missing 1 compiled/);
  put(join(packaged, "BUILD_ID"), "different");
  assert.throws(() => verifyResidencyChunks(output), /Different standalone build/);
});
