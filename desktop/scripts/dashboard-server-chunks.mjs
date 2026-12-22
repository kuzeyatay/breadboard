// Turbopack's route tracing can drop compiled server modules when their
// generated hash looks like an excluded file extension. Only handle direct
// compiler outputs in this build's own server/chunks tree. Never broaden
// the project's trace exclusions or copy user files, backups or source maps.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

function files(root, directory = "") {
  const names = [];
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const name = directory ? directory + "/" + entry.name : entry.name;
    assert(!entry.isSymbolicLink(), "Unexpected linked server chunk");
    if (entry.isDirectory()) names.push(...files(root, name));
    else if (entry.isFile() && name.endsWith(".js")) names.push(name);
  }
  return names;
}

function read(root, name) {
  const file = join(root, name);
  const info = lstatSync(file);
  assert(info.isFile() && info.size > 0 && info.nlink === 1, "Empty or indirect build artifact");
  return readFileSync(file);
}

function checkDirectory(dir) {
  assert(lstatSync(dir).isDirectory() && !relative(dir, realpathSync.native(dir)), "Missing or indirect build directory");
}

// Every dataTraceExcludes pattern in dashboard/next.config.ts that fits inside
// a seven-character chunk hash. Next matches them anywhere in a name, so
// "tmp-*" drops "src_lib_0l_tmp-._.js" just as "*.db" drops "...__0p0m.db._.js".
const extension = /\.(?:db|md|pem|log|txt|key|p12|pfx|lock|mp[34]|mov|mkv|webm|avi|wav|m4a|ogg|flac|env)|tmp-/i;
// Turbopack names a server chunk "<prefix>_<seven-character hash>[._].js". The
// prefix comes from the module path and may be a group ("[root-of-the-server]_",
// "[externals]_crypto"), a path ("src_lib", "node_modules_zod_v4"), a bare
// directory ("src_02a0.md._.js") or empty ("_05xi4md._.js"). The prefix never
// contains a dot, so a name like "notes.db._.js" fails.
const generated = /^(?:ssr\/)?[a-zA-Z0-9@[\]_-]*_[a-z0-9.~_-]{7}(?:\._)?\.js$/;

function validateModule(name, data) {
  assert(generated.test(name) && extension.test(name), "Unexpected missing server module " + name);
  const code = data.toString("utf8");
  assert(/^module\.exports=\[\d+,/.test(code) && code.trimEnd().endsWith(
    "//# sourceMappingURL=" + encodeURIComponent(basename(name)) + ".map"),
    "Unexpected compiler output for " + name);
}

// The QA invocation is read-only. Only a fresh production build should
// request staging, after trace safety passes and before publishing a manifest.
export function checkServerChunks(output, distName, { stageMissing = false } = {}) {
  assert(distName && distName !== "." && distName !== ".." && !/[\\/:]/.test(distName), "Invalid standalone output name");
  const base = resolve(output);
  const packaged = join(base, "standalone", distName);
  const source = join(base, "server", "chunks");
  const copy = join(packaged, "server", "chunks");
  for (const dir of [base, join(base, "standalone"), packaged, join(base, "server"), source,
    join(packaged, "server"), copy]) checkDirectory(dir);
  const buildId = read(base, "BUILD_ID");
  assert(read(packaged, "BUILD_ID").equals(buildId), "Different standalone build ID");
  const names = files(source).sort(), copied = new Set(files(copy));
  assert(names.length > 0, "No compiled JavaScript chunks");
  const missing = names.filter(name => !copied.has(name));
  if (!stageMissing) assert(!missing.length, "Missing " + missing.length + " compiled JavaScript chunks from standalone, including " +
    missing.slice(0, 3).join(", "));
  assert.equal(copied.size + missing.length, names.length, "Unexpected standalone JavaScript chunks");

  // Check all candidates before writing any file. Never replace an existing
  // file or traverse a linked destination. A failed build stays unpublished.
  const atRisk = names.filter(name => extension.test(name));
  const pending = new Map();
  for (const name of missing) {
    const data = read(source, name);
    validateModule(name, data);
    if (name.startsWith("ssr/")) checkDirectory(join(copy, "ssr"));
    pending.set(name, data);
  }
  for (const name of atRisk) {
    if (!pending.has(name)) assert(read(source, name).equals(read(copy, name)),
      "Mismatched server chunk with extension-like hash");
  }
  for (const [name, data] of pending) {
    writeFileSync(join(copy, name), data, { flag: "wx" });
    assert(read(copy, name).equals(data), "Server module failed verification after staging");
  }
  return {
    buildIdSha256: createHash("sha256").update(buildId).digest("hex"),
    chunkNamesSha256: createHash("sha256").update(JSON.stringify(names)).digest("hex"),
    javascript: names.length, nested: names.filter(name => name.includes("/")).length,
    extensionMatchesChecked: atRisk.length, staged: pending.size, missing: 0,
  };
}
