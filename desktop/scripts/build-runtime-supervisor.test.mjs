import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stageRuntimeBinary, symbolOptions } from "./build-runtime-supervisor.mjs";

const msvc = symbolOptions("x86_64-pc-windows-msvc", "objcopy.exe");
const gnu = symbolOptions("x86_64-pc-windows-gnu", "objcopy.exe");

function fixture(t, stem = "breadboard-runtime") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-symbols-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const symbols = path.join(dir, "runtime-symbols");
  const name = stem + ".exe";
  const built = path.join(dir, name);
  const staged = path.join(bin, name);
  const archive = bytes => path.join(symbols, stem, createHash("sha256").update(bytes).digest("hex"));
  const stage = (options, run) => stageRuntimeBinary({ built, staged }, symbols, options, run);
  return { dir, bin, symbols, name, built, staged, archive, stage };
}

test("the release override only applies to Windows targets with a symbol separation path", () => {
  assert.deepEqual(msvc.env, { CARGO_PROFILE_RELEASE_DEBUG: "1", CARGO_PROFILE_RELEASE_STRIP: "none" });
  assert.equal(msvc.objcopy, null);
  assert.equal(gnu.objcopy, "objcopy.exe");
  assert.equal(symbolOptions("x86_64-pc-windows-gnu", null), null);
  assert.equal(symbolOptions("x86_64-unknown-linux-gnu", "objcopy.exe"), null);
});

test("MSVC archives the exact image and matching PDB, never a stale PDB or a PDB in resources/bin", async t => {
  const { dir, bin, name, built, staged, archive, stage } = fixture(t);
  const guid = Buffer.from("0123456789abcdef");
  const age = Buffer.from([2, 0, 0, 0]);
  const image = Buffer.concat([Buffer.from("MZ...RSDS"), guid, age, Buffer.from("breadboard_runtime.pdb")]);
  const pdb = Buffer.concat([Buffer.from("PDB"), age, guid]);
  fs.writeFileSync(built, image);
  fs.writeFileSync(path.join(dir, "breadboard_runtime.pdb"), Buffer.concat([Buffer.from([1, 0, 0, 0]), guid]));
  await assert.rejects(stage(msvc), /No matching MSVC PDB/);
  assert.equal(fs.existsSync(staged), false);
  fs.writeFileSync(path.join(dir, "breadboard_runtime.pdb"), pdb);
  await stage(msvc);
  assert.deepEqual(fs.readdirSync(bin), [name]);
  assert.deepEqual(fs.readFileSync(staged), image);
  assert.deepEqual(fs.readFileSync(path.join(archive(image), name)), image);
  assert.deepEqual(fs.readFileSync(path.join(archive(image), "breadboard_runtime.pdb")), pdb);
});

test("GNU stages only stripped bytes and keeps the matching private image even across overlapping builds", async t => {
  const { bin, built, staged, archive, stage, name } = fixture(t, "runtime-supervisor");
  fs.writeFileSync(built, "image + debug");
  await stage(gnu, (program, [flag, input, output]) => {
    assert.equal(program, "objcopy.exe");
    assert.equal(flag, "--strip-all");
    fs.writeFileSync(built, "new build");
    assert.equal(fs.readFileSync(input, "utf8"), "image + debug");
    fs.writeFileSync(output, "image");
    return { status: 0 };
  });
  assert.deepEqual(fs.readdirSync(bin), [name]);
  assert.equal(fs.readFileSync(staged, "utf8"), "image");
  assert.equal(fs.readFileSync(path.join(archive("image"), name), "utf8"), "image");
  assert.equal(fs.readFileSync(path.join(archive("image"), "runtime-supervisor.debug.exe"), "utf8"), "image + debug");
  await assert.rejects(stage(gnu, () => ({ status: 1 })), /Could not strip/);
  await assert.rejects(stage(gnu, (_, [, input, output]) => {
    fs.copyFileSync(input, output);
    return { status: 0 };
  }), /unstripped output/);
  assert.equal(fs.readFileSync(staged, "utf8"), "image");
});

test("retention caps distinct builds per executable and leaves unrelated files alone", async t => {
  const { built, archive, stage } = fixture(t);
  fs.mkdirSync(archive("other"), { recursive: true });
  fs.writeFileSync(path.join(archive("other"), "notes"), "keep");
  for (const id of ["1", "2", "3", "4", "5", "6", "6"]) {
    fs.writeFileSync(built, id + " with debug");
    await stage(gnu, (_, [, , output]) => {
      fs.writeFileSync(output, id);
      return { status: 0 };
    });
    fs.utimesSync(archive(id), Number(id), Number(id));
  }
  assert.equal(fs.existsSync(archive("1")), false);
  assert.equal(fs.existsSync(path.join(archive("other"), "notes")), true);
  assert.equal(fs.readdirSync(path.dirname(archive("6"))).length, 6);
});
