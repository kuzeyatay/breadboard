import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { readMinidump } from "../src/main/minidump";

const BASE = 0x7fffe12345670000n;
const MISC = 128, EXCEPTION = 144, MODULES = 320, THREADS = 544, CRASHPAD = 576;
const FAULT = MODULES + 4 + 108;

function fixture(annotations: "simple" | "module" | "objects" = "objects") {
  const data = Buffer.alloc(2048);
  function location(at: number, size: number, rva: number) {
    data.writeUInt32LE(size, at);
    data.writeUInt32LE(rva, at + 4);
  }
  function string(at: number, text: string, encoding: BufferEncoding = "utf16le") {
    const bytes = Buffer.from(text, encoding);
    data.writeUInt32LE(bytes.length, at);
    bytes.copy(data, at + 4);
  }
  data.write("MDMP");
  data.writeUInt32LE(0x1234a793, 4);
  data.writeUInt32LE(5, 8);
  data.writeUInt32LE(32, 12);
  data.writeUInt32LE(1_800_000_000, 20);
  function stream(index: number, type: number, size: number, rva: number) {
    data.writeUInt32LE(type, 32 + index * 12);
    location(36 + index * 12, size, rva);
  }
  stream(0, 15, 12, MISC);
  data.writeUInt32LE(12, MISC);
  data.writeUInt32LE(1, MISC + 4);
  data.writeUInt32LE(42, MISC + 8);
  stream(1, 6, 168, EXCEPTION);
  data.writeUInt32LE(7, EXCEPTION);
  data.writeUInt32LE(0xc0000409, EXCEPTION + 8);
  data.writeBigUInt64LE(BASE + 0x123n, EXCEPTION + 24);
  data.writeUInt32LE(1, EXCEPTION + 32);
  data.writeBigUInt64LE(7n, EXCEPTION + 40);
  stream(2, 4, 220, MODULES);
  data.writeUInt32LE(2, MODULES);
  data.writeBigUInt64LE(0x10000n, MODULES + 4);
  data.writeUInt32LE(0x1000, MODULES + 12);
  data.writeUInt32LE(1024, MODULES + 24);
  string(1024, "C:\\Private\\Breadboard.exe");
  data.writeBigUInt64LE(BASE, FAULT);
  data.writeUInt32LE(0x2000, FAULT + 8);
  data.writeUInt32LE(0xfedcba98, FAULT + 16);
  data.writeUInt32LE(1120, FAULT + 20);
  string(1120, "/private/path/runtime.dll");
  location(FAULT + 76, 80, 1200);
  data.write("RSDS", 1200);
  Buffer.from("123456789abcdef00123456789abcdef", "hex").copy(data, 1204);
  data.writeUInt32LE(10, 1220);
  data.write("private debug file path.pdb", 1224);
  stream(3, 24, 28, THREADS);
  data.writeUInt32LE(2, THREADS);
  data.writeUInt32LE(4, THREADS + 4);
  data.writeBigUInt64LE(1300n, THREADS + 8);
  data.writeUInt32LE(7, THREADS + 16);
  data.writeBigUInt64LE(1400n, THREADS + 20);
  string(1300, "private document");
  string(1400, "breadboard-service-controller");
  stream(4, 0x43500001, 64, CRASHPAD);
  data.writeUInt32LE(1, CRASHPAD);
  if (annotations === "simple") {
    location(CRASHPAD + 36, 12, 768);
  } else {
    location(CRASHPAD + 44, 16, 656);
    data.writeUInt32LE(1, 656);
    location(664, 28, 688);
    data.writeUInt32LE(1, 688);
    if (annotations === "module") location(700, 12, 768);
    else location(708, 16, 768);
  }
  data.writeUInt32LE(1, 768);
  data.writeUInt32LE(832, 772);
  if (annotations === "objects") data.writeUInt16LE(1, 776);
  data.writeUInt32LE(880, annotations === "objects" ? 780 : 776);
  string(832, "ptype", "utf8");
  string(880, "renderer", "utf8");
  return data;
}

function tempReport(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-minidump-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "test.dmp");
}

test("extracts only bounded exception metadata and resolves 64-bit addresses exactly", t => {
  const file = tempReport(t);
  for (const kind of ["simple", "module", "objects"] as const) {
    fs.writeFileSync(file, fixture(kind));
    assert.deepEqual(readMinidump(file), {
      pid: 42, timestampMs: 1_800_000_000_000, executable: "Breadboard.exe",
      exceptionCode: "0xc0000409", threadId: 7, threadName: "breadboard-service-controller",
      module: "runtime.dll", moduleOffset: "0x123", moduleTimestamp: 0xfedcba98,
      debugId: "78563412BC9AF0DE0123456789ABCDEFA", fastFailCode: 7, processType: "renderer",
    });
  }
});

test("omits untrusted labels, unrelated exception parameters and out-of-image addresses", t => {
  const file = tempReport(t);
  const data = fixture();
  data.writeUInt32LE(0, MISC + 4);
  data.writeUInt32LE(0x80000003, EXCEPTION + 8);
  data.writeUInt32LE(4, EXCEPTION);
  data.writeBigUInt64LE(BASE + 0x2000n, EXCEPTION + 24);
  data.write("private!", 884);
  data.writeUInt32LE(1300, MODULES + 24);
  fs.writeFileSync(file, data);
  const result = readMinidump(file);
  assert.ok(result);
  assert.equal(result.exceptionCode, "0x80000003");
  assert.equal(result.threadId, 4);
  for (const key of ["pid", "fastFailCode", "executable", "threadName", "module", "moduleOffset",
    "moduleTimestamp", "debugId", "processType"] as const) assert.equal(result[key], null, key);
  assert.doesNotMatch(JSON.stringify(result), /private/i);
});

test("reads partial metadata without inventing fields when optional streams are absent", t => {
  const file = tempReport(t);
  const data = fixture();
  data.writeUInt32LE(1, 8);
  fs.writeFileSync(file, data.subarray(0, MISC + 12));
  const result = readMinidump(file);
  assert.equal(result?.pid, 42);
  assert.equal(result?.exceptionCode, null);
  assert.equal(result?.processType, null);
});

test("reads metadata only and skips unrelated binary payloads", t => {
  const file = tempReport(t);
  const data = fixture();
  data.writeUInt32LE(6, 8);
  data.writeUInt32LE(5, 92); // MemoryListStream
  data.writeUInt32LE(512, 96);
  data.writeUInt32LE(1536, 100);
  fs.writeFileSync(file, data);
  const reads = t.mock.method(fs, "readSync");
  assert.equal(readMinidump(file)?.processType, "renderer");
  const calls = reads.mock.calls;
  assert.ok(calls.length > 0 && calls.length <= 256);
  for (const call of calls) {
    const [, , , length, position] = call.arguments as unknown as [number, Buffer, number, number, number];
    assert.ok(position >= 0 && position + length <= 1536);
  }
});

test("rejects malformed, truncated and oversized reports before unbounded reads", t => {
  const file = tempReport(t);
  assert.equal(readMinidump(file), null);
  assert.equal(readMinidump(path.dirname(file)), null);
  for (const offset of [0, 4, 8, 12, 36, 40, EXCEPTION + 32, MODULES, FAULT + 80,
    THREADS, THREADS + 24, CRASHPAD + 48, 768, 1024]) {
    const data = fixture();
    data.writeUInt32LE(0xffffffff, offset);
    fs.writeFileSync(file, data);
    assert.equal(readMinidump(file), null, "offset " + offset);
  }
  fs.writeFileSync(file, fixture().subarray(0, 1200));
  assert.equal(readMinidump(file), null);
  fs.writeFileSync(file, fixture());
  fs.truncateSync(file, 200 * 1024 * 1024 + 1);
  assert.equal(readMinidump(file), null);
});

test("rejects symlinks even when the target is valid", t => {
  const file = tempReport(t);
  fs.writeFileSync(file, fixture());
  let link = file + ".link";
  try {
    fs.symlinkSync(file, link, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    // On Windows without symlink privileges, reproduce the lstat metadata
    // while leaving the underlying valid file readable if the guard fails.
    const stats = fs.lstatSync(file, { bigint: true });
    stats.mode = BigInt(fs.constants.S_IFLNK);
    assert.ok(stats.isSymbolicLink());
    t.mock.method(fs, "lstatSync", () => stats);
    link = file;
  }
  const open = t.mock.method(fs, "openSync");
  assert.equal(readMinidump(link), null);
  assert.equal(open.mock.callCount(), 0);
});
