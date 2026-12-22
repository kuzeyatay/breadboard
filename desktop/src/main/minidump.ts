import * as fs from "node:fs";

export interface MinidumpInfo {
  pid: number | null;
  timestampMs: number;
  executable: string | null;
  exceptionCode: string | null;
  threadId: number | null;
  threadName: string | null;
  module: string | null;
  moduleOffset: string | null;
  /** Raw PE TimeDateStamp, which can be a reproducible build identifier. */
  moduleTimestamp: number | null;
  /** Breakpad identifier of the faulting module (PDB GUID and age). */
  debugId: string | null;
  fastFailCode: number | null;
  processType: string | null;
  runtimeFault?: "rust-panic" | "service-controller" | "worker-dispatcher";
}

const MAX_FILE_BYTES = 200 * 1024 * 1024;
const THREAD_NAMES = new Set([
  "breadboard-service-controller", "runtime-generation-owner", "runtime-parent-watch",
  "runtime-process-owner-events", "runtime-retention", "runtime-worker-dispatcher",
  "runtime-worker-owner", "recall-history-check", "recall-history-compaction",
]);
const PROCESS_TYPES = new Set(["browser", "renderer", "gpu-process", "utility", "zygote", "node"]);
const MODULES = 4, EXCEPTION = 6, MISC = 15, THREAD_NAMES_STREAM = 24, CRASHPAD = 0x43500001;
// See RuntimePaths::write_runtime_failure_snapshot. Read the one fixed
// 12-byte stream and only the requesting thread's stack descriptor.
const THREADS = 3, RUNTIME_FAULT = 0x42420001;
type Location = { rva: number; size: number };

/** For shared hosts like python.exe, a PID and a basename are not an identity.
 * The full path is compared in memory and never returned in a summary. */
export interface MinidumpProcess {
  executablePaths: readonly string[];
  startedAtMs: number;
  runtimeSnapshot?: true;
}

function windowsImage(path: string): string {
  return path.replaceAll("/", "\\").toLowerCase()
    .replace(/^\\\\\?\\unc\\/, "\\\\").replace(/^\\\\\?\\/, "");
}

function check(valid: boolean): void {
  if (!valid) throw new Error("Invalid minidump metadata");
}

// All offsets refer to the open file. Never load a dump, stack, thread context,
// exception text, PDB path, or general annotation dictionary into memory.
function parse(fd: number, fileSize: number, expected?: MinidumpProcess): MinidumpInfo {
  let bytesLeft = 384 * 1024;
  let readsLeft = 256;
  function read(rva: number, size: number): Buffer {
    check(Number.isSafeInteger(rva) && rva >= 0 && size >= 0 && rva + size <= fileSize);
    check(--readsLeft >= 0 && (bytesLeft -= size) >= 0);
    const data = Buffer.alloc(size);
    check(fs.readSync(fd, data, 0, size, rva) === size);
    return data;
  }
  function location(data: Buffer, offset: number): Location {
    const size = data.readUInt32LE(offset), rva = data.readUInt32LE(offset + 4);
    check(size === 0 || (rva >= 32 && rva + size <= fileSize));
    return { rva, size };
  }
  function prefix(loc: Location, size: number): Buffer {
    check(loc.size >= size);
    return read(loc.rva, size);
  }
  function table(loc: Location, width: number, limit: number): Buffer {
    const count = prefix(loc, 4).readUInt32LE();
    check(count <= limit && 4 + count * width <= loc.size);
    return read(loc.rva + 4, count * width);
  }
  function wideString(rva: number): string | null {
    if (!rva) return null;
    const size = read(rva, 4).readUInt32LE();
    check(size % 2 === 0 && rva + 4 + size <= fileSize);
    if (!size || size > 4096) return null;
    return read(rva + 4, size).toString("utf16le");
  }
  function imageName(entry: Buffer): string | null {
    const name = wideString(entry.readUInt32LE(20))?.split(/[\\/]/).pop();
    return name && /^[\w-][\w .()+-]{0,119}\.(?:exe|dll|node|sys|drv|ocx)$/i.test(name)
      ? name : null;
  }
  function codeViewId(entry: Buffer): string | null {
    const cv = location(entry, 76);
    if (cv.size < 24) return null;
    const record = prefix(cv, 24);
    if (record.readUInt32LE() !== 0x53445352) return null; // RSDS
    const guid = record.subarray(4, 20);
    guid.subarray(0, 4).reverse();
    guid.subarray(4, 6).reverse();
    guid.subarray(6, 8).reverse();
    return (guid.toString("hex") + record.readUInt32LE(20).toString(16)).toUpperCase();
  }

  function processType(stream: Location): string | null {
    // Crashpad uses length-prefixed UTF-8 strings. Look up only "ptype" and
    // inspect its value only for a simple string or a type-1 annotation object.
    let remaining = 80;
    function find(loc: Location, objects = false): string | null {
      if (!loc.size) return null;
      const width = objects ? 12 : 8;
      const entries = table(loc, width, 256);
      for (let i = 0; i < entries.length && remaining > 0; i += width) {
        remaining--;
        if (objects && entries.readUInt16LE(i + 4) !== 1) continue;
        const key = entries.readUInt32LE(i);
        if (read(key, 4).readUInt32LE() !== 5 || read(key + 4, 5).toString() !== "ptype") continue;
        const value = entries.readUInt32LE(i + width - 4);
        const size = read(value, 4).readUInt32LE();
        if (!size || size > 24) return null;
        const type = read(value + 4, size).toString();
        return PROCESS_TYPES.has(type) ? type : null;
      }
      return null;
    }
    const info = prefix(stream, 52);
    if (info.readUInt32LE() !== 1) return null;
    const global = find(location(info, 36));
    const modules = location(info, 44);
    if (global || !modules.size) return global;
    const links = table(modules, 12, 256);
    // Electron writes process annotations on the executable (module zero).
    for (let i = 0; i < links.length; i += 12) {
      if (links.readUInt32LE(i) !== 0) continue;
      const module = prefix(location(links, i + 4), 28);
      if (module.readUInt32LE() !== 1) return null;
      return find(location(module, 12)) ?? find(location(module, 20), true);
    }
    return null;
  }

  const header = read(0, 32);
  check(header.readUInt32LE() === 0x504d444d && header.readUInt16LE(4) === 0xa793);
  const count = header.readUInt32LE(8), directory = header.readUInt32LE(12);
  check(count > 0 && count <= 128 && directory >= 32);
  const entries = read(directory, count * 12);
  const streams = new Map<number, Location>();
  for (let i = 0; i < entries.length; i += 12) {
    const type = entries.readUInt32LE(i);
    const loc = location(entries, i + 4);
    if (![MODULES, EXCEPTION, MISC, THREAD_NAMES_STREAM, CRASHPAD].includes(type) &&
        !(expected?.runtimeSnapshot && (type === RUNTIME_FAULT || type === THREADS))) continue;
    check(!streams.has(type) && loc.size > 0);
    streams.set(type, loc);
  }
  check(streams.size > 0);
  const result: MinidumpInfo = {
    pid: null, timestampMs: header.readUInt32LE(20) * 1000, executable: null,
    exceptionCode: null, threadId: null, threadName: null, module: null,
    moduleOffset: null, moduleTimestamp: null, debugId: null, fastFailCode: null, processType: null,
  };
  const misc = streams.get(MISC);
  if (expected) {
    check(!!misc && streams.has(MODULES));
    if (expected.runtimeSnapshot) {
      const fault = streams.get(RUNTIME_FAULT), threads = streams.get(THREADS);
      if (!fault || !threads) throw new Error("Missing Runtime snapshot streams");
      check(fault.size === 12 && !streams.has(EXCEPTION) && fileSize <= 32 * 1024 * 1024);
      // Only filtered thread stacks. Do not collect a full-memory image.
      // DbgHelp can also mark AVX register context on supported CPUs.
      const withAvxContext = 0x200000n;
      check((header.readBigUInt64LE(24) & ~withAvxContext) === 0x21008n);
      const fields = prefix(fault, 12);
      const causes = ["rust-panic", "service-controller", "worker-dispatcher"] as const;
      const cause = causes[fields.readUInt32LE(8) - 1];
      if (fields.readUInt32LE() !== 1 || !cause) throw new Error("Invalid Runtime snapshot version or cause");
      result.threadId = fields.readUInt32LE(4);
      result.runtimeFault = cause;
      const entries = table(threads, 48, 2048);
      let found = false;
      for (let i = 0; i < entries.length; i += 48) {
        if (entries.readUInt32LE(i) !== result.threadId) continue;
        found = location(entries, i + 32).size > 0 && location(entries, i + 40).size > 0;
        break;
      }
      check(!!result.threadId && found);
    } else {
      check(streams.has(EXCEPTION));
    }
  }
  if (misc) {
    const data = prefix(misc, expected ? 24 : 12);
    check(data.readUInt32LE() >= data.length && data.readUInt32LE() <= misc.size);
    if (data.readUInt32LE(4) & 1) result.pid = data.readUInt32LE(8) || null;
    if (expected) {
      // MINIDUMP_MISC1_PROCESS_TIMES makes ProcessCreateTime valid (time_t).
      // The supervisor starts its monotonic timer just before launching the job.
      check(!!result.pid && !!(data.readUInt32LE(4) & 2) &&
        Math.abs(data.readUInt32LE(12) * 1000 - expected.startedAtMs) <= 5000);
    }
  }
  let address: bigint | null = null;
  const exception = streams.get(EXCEPTION);
  if (exception) {
    check(exception.size >= 168);
    const data = prefix(exception, 48);
    const code = data.readUInt32LE(8), parameters = data.readUInt32LE(32);
    check(parameters <= 15);
    result.threadId = data.readUInt32LE() || null;
    result.exceptionCode = "0x" + code.toString(16).padStart(8, "0");
    address = data.readBigUInt64LE(24);
    if (code === 0xc0000409 && parameters && !data.readUInt32LE(44)) {
      result.fastFailCode = data.readUInt32LE(40);
    }
  }
  const names = streams.get(THREAD_NAMES_STREAM);
  if (names && result.threadId) {
    const threads = table(names, 12, 4096);
    for (let i = 0; i < threads.length; i += 12) {
      if (threads.readUInt32LE(i) !== result.threadId) continue;
      const name = wideString(Number(threads.readBigUInt64LE(i + 4)));
      if (name && THREAD_NAMES.has(name)) result.threadName = name;
      break;
    }
  }
  const modules = streams.get(MODULES);
  if (modules) {
    const images = table(modules, 108, 2048);
    if (expected) {
      const image = images.length ? wideString(images.readUInt32LE(20)) : null;
      check(!!image && expected.executablePaths.some(file => windowsImage(file) === windowsImage(image)));
    }
    if (images.length) result.executable = imageName(images);
    for (let i = 0; i < images.length && address !== null; i += 108) {
      const offset = address - images.readBigUInt64LE(i);
      if (offset < 0n || offset >= BigInt(images.readUInt32LE(i + 8))) continue;
      const image = images.subarray(i, i + 108);
      result.module = i ? imageName(image) : result.executable;
      result.moduleOffset = "0x" + offset.toString(16);
      result.moduleTimestamp = image.readUInt32LE(16);
      result.debugId = codeViewId(image);
      break;
    }
  }
  const crashpad = streams.get(CRASHPAD);
  if (crashpad) result.processType = processType(crashpad);
  return result;
}

export function readMinidump(file: string, expected?: MinidumpProcess): MinidumpInfo | null {
  try {
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.size < 32 || before.size > MAX_FILE_BYTES) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
      | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const current = fs.fstatSync(fd, { bigint: true });
      if (!current.isFile() || before.dev !== current.dev || before.ino !== current.ino
        || before.size !== current.size) return null;
      if (expected && current.nlink !== 1n) return null;
      return parse(fd, Number(current.size), expected);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing, incomplete, locked, and malformed reports must never block recovery.
    return null;
  }
}
