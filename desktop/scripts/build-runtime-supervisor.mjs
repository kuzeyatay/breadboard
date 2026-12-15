import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copyFileWithLockRetry } from "./copy-file-with-retry.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopRoot, "..");

const stagedBinDir = path.join(desktopRoot, "resources", "bin");
const manifest = path.join(repoRoot, "native", "Cargo.toml");
const targetDir = path.join(repoRoot, "native", "target");
const retainedBuilds = 5;

function findProgram(name) {
  const lookup = spawnSync("where.exe", [name], { encoding: "utf8", windowsHide: true });
  return lookup.status === 0 ? lookup.stdout.split(/\r?\n/).find(Boolean) : null;
}

// Scope the profile override to this Cargo invocation. Ordinary Cargo builds keep
// their existing profile, as do targets where we cannot separate the symbols.
export function symbolOptions(target, objcopy) {
  const msvc = target.endsWith("-windows-msvc");
  if (!msvc && !(target.endsWith("-windows-gnu") && objcopy)) return null;
  return {
    objcopy: msvc ? null : objcopy,
    env: { CARGO_PROFILE_RELEASE_DEBUG: "1", CARGO_PROFILE_RELEASE_STRIP: "none" },
  };
}

function matchingPdb(executable, image) {
  // MSVC embeds the CodeView signature followed by the PDB's GUID and age.
  // In the PDB information stream the same age precedes the GUID. A leftover
  // PDB from a different link must never be filed under this image's hash.
  const name = path.basename(executable, ".exe");
  for (const stem of new Set([name.replaceAll("-", "_"), name])) {
    const pdb = path.join(path.dirname(executable), stem + ".pdb");
    if (!fs.existsSync(pdb)) continue;
    const data = fs.readFileSync(pdb);
    for (let i = image.indexOf("RSDS"); i >= 0 && i + 24 <= image.length; i = image.indexOf("RSDS", i + 4)) {
      if (image.readUInt32LE(i + 20) === 0) continue;
      const signature = Buffer.concat([image.subarray(i + 20, i + 24), image.subarray(i + 4, i + 20)]);
      if (data.includes(signature)) return { name: path.basename(pdb), data };
    }
  }
  throw new Error(`[native-runtime] No matching MSVC PDB for ${executable}`);
}

function pruneSymbols(root, current, files) {
  const older = fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && entry.name !== current)
    .map(entry => path.join(root, entry.name))
    .filter(dir => fs.readdirSync(dir).every(name => files.includes(name)))
    .map(dir => ({ dir, time: fs.statSync(dir).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  for (const { dir } of older.slice(retainedBuilds - 1)) {
    // Never recursively delete an unfamiliar directory or a developer's files.
    for (const name of files) fs.rmSync(path.join(dir, name), { force: true });
    fs.rmdirSync(dir);
  }
}

/** Only the staged executable is packaged. The ignored archive holds its exact
 * bytes and either its PDB or the GNU executable with embedded DWARF. */
export async function stageRuntimeBinary({ built, staged }, symbolsDir, options, run = spawnSync) {
  const stage = source => copyFileWithLockRetry(source, staged, {
    onRetry: () => console.warn(`[native-runtime] waiting for a previous Breadboard process to release ${staged}`),
  });
  if (!options) return stage(built);
  const name = path.basename(built);
  const stem = path.basename(name, ".exe");
  const root = path.join(symbolsDir, stem);
  fs.mkdirSync(root, { recursive: true });
  const temp = fs.mkdtempSync(path.join(root, ".stage-"));
  const imagePath = path.join(temp, name);
  const debugPath = path.join(temp, stem + ".debug.exe");
  try {
    if (options.objcopy) {
      // Strip a snapshot so another Cargo build cannot replace the symbols
      // between producing the distributable binary and archiving the pair.
      fs.copyFileSync(built, debugPath);
      const result = run(options.objcopy, ["--strip-all", debugPath, imagePath], { windowsHide: true, stdio: "inherit" });
      if (result.status !== 0) throw new Error(`[native-runtime] Could not strip private debug information from ${name}`);
    } else {
      fs.copyFileSync(built, imagePath);
    }
    const image = fs.readFileSync(imagePath);
    if (!image.length || (options.objcopy && fs.statSync(debugPath).size === image.length && image.equals(fs.readFileSync(debugPath)))) {
      throw new Error(`[native-runtime] Missing or unstripped output for ${name}`);
    }
    const hash = createHash("sha256").update(image).digest("hex");
    const dir = path.join(root, hash);
    const pdb = options.objcopy ? null : matchingPdb(built, image);
    fs.mkdirSync(dir, { recursive: true });
    if (pdb) fs.writeFileSync(path.join(dir, pdb.name), pdb.data);
    else fs.copyFileSync(debugPath, path.join(dir, path.basename(debugPath)));
    fs.copyFileSync(imagePath, path.join(dir, name));
    const now = new Date();
    fs.utimesSync(dir, now, now);
    await stage(imagePath);
    console.log(`[native-runtime] private symbols: ${dir}`);
    try { pruneSymbols(root, hash, [name, stem + ".debug.exe", stem + ".pdb", stem.replaceAll("-", "_") + ".pdb"]); }
    catch (error) { console.warn("[native-runtime] Could not trim old symbols:", error.message); }
  } finally {
    fs.rmSync(imagePath, { force: true });
    fs.rmSync(debugPath, { force: true });
    fs.rmdirSync(temp);
  }
}

async function buildRuntimeSupervisor() {
  const cargo = findProgram("cargo.exe");
  if (!cargo) {
    console.error(
      "[native-runtime] Cargo is required; refusing to retain or package unverified stale runtime binaries.",
    );
    process.exit(1);
  }
  const explicitTarget = process.env.CARGO_BUILD_TARGET;
  const target = explicitTarget || spawnSync(process.env.RUSTC || "rustc.exe", ["-vV"], {
    cwd: repoRoot, encoding: "utf8", windowsHide: true,
  }).stdout?.match(/^host: (\S+)/m)?.[1] || "";
  const symbols = symbolOptions(target, target.endsWith("-windows-gnu") && findProgram("objcopy.exe"));
  if (!symbols) console.warn("[native-runtime] No private symbols available for this target/toolchain.");
  const build = spawnSync(cargo, [
    "build",
    "--release",
    "--locked",
    // Lean startup must use the already provisioned Cargo dependency cache.
    // This also prevents index refreshes from stalling an offline launch.
    ...(process.env.BREADBOARD_DESKTOP_DASHBOARD_MODE === "standalone" ? ["--offline"] : []),
    "--manifest-path",
    manifest,
    "--package",
    "breadboard-runtime-supervisor",
    "--package",
    "breadboard-runtime-cli",
    "--target-dir",
    targetDir,
  ], {
    cwd: repoRoot,
    env: { ...process.env, ...symbols?.env },
    stdio: "inherit",
    shell: false,
  });
  if (build.status !== 0) {
    if (process.env.BREADBOARD_DESKTOP_DASHBOARD_MODE === "standalone") {
      console.error(
        "[native-runtime] Lean builds use cached Rust dependencies. If Cargo reports a missing dependency, " +
        "run npm --prefix desktop run prepare:native-runtime once while online, then retry desktop:dev:lean.",
      );
    }
    process.exit(build.status ?? 1);
  }
  const releaseDir = explicitTarget && /^[\w-]+-windows-(?:msvc|gnu)$/.test(explicitTarget)
    ? path.join(targetDir, explicitTarget, "release")
    : path.join(targetDir, "release");
  const artifacts = [
    {
      built: path.join(releaseDir, "runtime-supervisor.exe"),
      staged: path.join(stagedBinDir, "runtime-supervisor.exe"),
      label: "transitional containment helper",
    },
    {
      built: path.join(releaseDir, "breadboard-runtime.exe"),
      staged: path.join(stagedBinDir, "breadboard-runtime.exe"),
      label: "Runtime V2 authority",
    },
  ];
  fs.mkdirSync(stagedBinDir, { recursive: true });
  for (const artifact of artifacts) {
    if (!fs.existsSync(artifact.built)) {
      throw new Error(`Cargo produced no ${artifact.label} at ${artifact.built}`);
    }
    await stageRuntimeBinary(artifact, path.join(targetDir, "runtime-symbols"), symbols);
    console.log(`[native-runtime] staged ${artifact.label}: ${artifact.staged}`);
  }
}

if (process.platform === "win32" && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildRuntimeSupervisor();
}
