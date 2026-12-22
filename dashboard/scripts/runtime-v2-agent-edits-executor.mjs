import { sameRuntimePath as samePath, runtimePathWithin as pathWithin } from "./runtime-v2-paths.mjs";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SNAPSHOT_REF_PREFIX = "refs/breadboard/agent-edits";
const SNAPSHOT_INDEX = "breadboard-agent-edits-index";
const GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const MAX_PATH_BYTES = 32 * 1024;
const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const GIT_BASE_ARGS = ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false"];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactRecord(value, keys) {
  return isRecord(value) &&
    Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

export function isAgentEditsSnapshotId(value) {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

function canonicalRepository(repositoryPath) {
  if (
    typeof repositoryPath !== "string" ||
    !path.isAbsolute(repositoryPath) ||
    repositoryPath !== repositoryPath.trim() ||
    /[\u0000\r\n]/u.test(repositoryPath) ||
    Buffer.byteLength(repositoryPath, "utf8") > MAX_PATH_BYTES
  ) throw new Error("The agent-edits repository path is invalid.");
  const resolved = path.resolve(repositoryPath);
  const metadata = fs.lstatSync(resolved);
  if (!metadata.isDirectory()) {
    throw new Error("The agent-edits repository is unavailable.");
  }
  const canonical = fs.realpathSync.native(resolved);
  const gitPath = path.join(canonical, ".git");
  const gitMetadata = fs.lstatSync(gitPath);
  if (
    (!gitMetadata.isDirectory() && !gitMetadata.isFile()) ||
    gitMetadata.isSymbolicLink()
  ) throw new Error("The agent-edits repository is not a Git worktree.");
  return canonical;
}

function canonicalFilePath(filePath) {
  if (
    typeof filePath !== "string" ||
    !filePath ||
    path.isAbsolute(filePath) ||
    /[\u0000\r\n]/u.test(filePath) ||
    Buffer.byteLength(filePath, "utf8") > MAX_PATH_BYTES
  ) throw new Error("The agent-edits file path is invalid.");
  const segments = filePath.replaceAll("\\", "/").split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("The agent-edits file path is invalid.");
  }
  return filePath;
}

export function validateAgentEditsRequest(value) {
  if (!isRecord(value) || typeof value.operation !== "string") {
    throw new Error("The canonical agent-edits request is invalid.");
  }
  const common = ["operation", "repositoryPath", "before", "after"];
  if (
    !["summary", "finalize", "patch", "undo"].includes(value.operation) ||
    !exactRecord(value, value.operation === "patch" ? [...common, "filePath"] : common) ||
    typeof value.repositoryPath !== "string" ||
    !path.isAbsolute(value.repositoryPath) ||
    value.repositoryPath !== value.repositoryPath.trim() ||
    /[\u0000\r\n]/u.test(value.repositoryPath) ||
    Buffer.byteLength(value.repositoryPath, "utf8") > MAX_PATH_BYTES ||
    !isAgentEditsSnapshotId(value.before) ||
    !isAgentEditsSnapshotId(value.after)
  ) throw new Error("The canonical agent-edits request is invalid.");
  if (value.operation === "patch") canonicalFilePath(value.filePath);
  return value;
}

function fixedGitExecutable(env = process.env) {
  const configured = env.BREADBOARD_GIT_BIN?.trim();
  if (!configured) {
    if (env.BREADBOARD_RUNTIME_V2_FIXED_TOOLS === "1") {
      throw new Error("The Runtime-owned Git executable is unavailable.");
    }
    return "git";
  }
  if (
    !path.isAbsolute(configured) ||
    /[\u0000\r\n]/u.test(configured) ||
    Buffer.byteLength(configured, "utf8") > MAX_PATH_BYTES
  ) throw new Error("The Runtime-owned Git executable is invalid.");
  const resolved = path.resolve(configured);
  const metadata = fs.lstatSync(resolved);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("The Runtime-owned Git executable is unavailable.");
  }
  return fs.realpathSync.native(resolved);
}

function sealedGitEnvironment(extra = {}) {
  const allowed = new Set([
    "APPDATA",
    "HOME",
    "LANG",
    "LC_ALL",
    "LOCALAPPDATA",
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "USERPROFILE",
  ]);
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name, item]) => allowed.has(name.toUpperCase()) && item !== undefined,
      ),
    ),
    GIT_CONFIG_NOSYSTEM: "1",
    ...extra,
  };
}

function gitArgs(repositoryPath, args) {
  return ["-C", repositoryPath, ...GIT_BASE_ARGS, ...args];
}

function git(repositoryPath, args, env = sealedGitEnvironment(), input) {
  return execFileSync(fixedGitExecutable(), gitArgs(repositoryPath, args), {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_BUFFER,
    windowsHide: true,
    env,
    input,
  });
}

function gitWithInput(repositoryPath, args, input, env) {
  execFileSync(fixedGitExecutable(), gitArgs(repositoryPath, args), {
    input,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_BUFFER,
    windowsHide: true,
    env,
    stdio: ["pipe", "ignore", "ignore"],
  });
}

function checkoutBytes(repositoryPath, snapshot, filePath) {
  return execFileSync(
    fixedGitExecutable(),
    gitArgs(repositoryPath, ["cat-file", "--filters", `${snapshot}:${filePath}`]),
    {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_BUFFER,
      windowsHide: true,
      env: sealedGitEnvironment(),
    },
  );
}

function snapshotEnvironment(repositoryPath) {
  const base = sealedGitEnvironment();
  // Independent worker processes can snapshot the same repository at once.
  // A private index per capture avoids collisions and makes an interrupted
  // older capture's lock unable to disable every later agent's edit receipts.
  const privateIndex = `${SNAPSHOT_INDEX}-${crypto.randomUUID()}`;
  const indexFile = git(
    repositoryPath,
    ["rev-parse", "--git-path", privateIndex],
    base,
  ).trim();
  return sealedGitEnvironment({
    GIT_INDEX_FILE: path.isAbsolute(indexFile)
      ? indexFile
      : path.join(repositoryPath, indexFile),
    GIT_AUTHOR_NAME: "Breadboard",
    GIT_AUTHOR_EMAIL: "agent@breadboard.local",
    GIT_COMMITTER_NAME: "Breadboard",
    GIT_COMMITTER_EMAIL: "agent@breadboard.local",
  });
}

function prepareSnapshotIndex(repositoryPath, env) {
  const indexFile = env.GIT_INDEX_FILE;
  if (indexFile && !fs.existsSync(indexFile)) {
    // read-tree recreates every entry with an empty stat cache. On a large
    // worktree the following add would reread every tracked file before the
    // coding agent could start. Seed only our private index with Git's cache;
    // the user's index is never opened for writing.
    const source = git(repositoryPath, ["rev-parse", "--git-path", "index"]).trim();
    const sourcePath = path.isAbsolute(source) ? source : path.join(repositoryPath, source);
    try {
      const metadata = fs.lstatSync(sourcePath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new Error("The repository index is not a regular file.");
      }
      fs.copyFileSync(sourcePath, indexFile, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      // A repository with no index (including an unborn repository) is valid.
      // Other copy failures must not continue with a partially copied index.
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (!indexFile || !fs.existsSync(indexFile)) {
    try {
      git(repositoryPath, ["read-tree", "HEAD"], env);
    } catch {
      git(repositoryPath, ["read-tree", "--empty"], env);
    }
    return;
  }
  // These flags are useful to the user's Git workflow, but an undo receipt
  // must capture the actual files even when Git was told not to inspect them.
  const unchecked = git(repositoryPath, ["ls-files", "-v", "-z"], env)
    .split("\0")
    .filter((entry) => entry && (entry[0] === "S" || /[a-z]/u.test(entry[0])))
    .map((entry) => entry.slice(2));
  if (unchecked.length > 0) {
    // Git applies only one of these bit operations per update-index call.
    for (const flag of ["--no-assume-unchanged", "--no-skip-worktree"]) {
      gitWithInput(repositoryPath, ["update-index", flag, "-z", "--stdin"],
        `${unchecked.join("\0")}\0`, env);
    }
  }
  const ignored = git(
    repositoryPath,
    ["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"],
    env,
  ).split("\0").filter(Boolean);
  if (ignored.length === 0) return;
  let trackedAtHead = new Set();
  try {
    trackedAtHead = new Set(
      git(repositoryPath, ["ls-tree", "-r", "--name-only", "-z", "HEAD"])
        .split("\0")
        .filter(Boolean),
    );
  } catch {
    // An unborn repository has no tracked paths to preserve.
  }
  const staleIgnored = ignored.filter((filePath) => !trackedAtHead.has(filePath));
  if (staleIgnored.length === 0) return;
  gitWithInput(
    repositoryPath,
    ["update-index", "--force-remove", "-z", "--stdin"],
    `${staleIgnored.join("\0")}\0`,
    env,
  );
}

function dropLiveDatabaseClusters(repositoryPath, env) {
  const markers = git(
    repositoryPath,
    ["ls-files", "--cached", "-z", "--", "*/PG_VERSION"],
    env,
  ).split("\0").filter(Boolean);
  if (markers.length === 0) return;
  const directories = new Set(
    markers.map((marker) => marker.slice(0, marker.lastIndexOf("/"))),
  );
  const roots = [...directories].filter(
    (candidate) => ![...directories].some(
      (other) => other !== candidate && candidate.startsWith(`${other}/`),
    ),
  );
  if (roots.length === 0) return;
  const indexed = git(
    repositoryPath,
    ["ls-files", "--cached", "-z", "--", ...roots],
    env,
  ).split("\0").filter(Boolean);
  if (indexed.length === 0) return;
  gitWithInput(
    repositoryPath,
    ["update-index", "--force-remove", "-z", "--stdin"],
    `${indexed.join("\0")}\0`,
    env,
  );
}

/** Worker-only snapshot primitive. It never runs in Next.js. */
export function captureAgentEditsSnapshot(repositoryPath) {
  let ownedIndex;
  try {
    const repository = canonicalRepository(repositoryPath);
    const env = snapshotEnvironment(repository);
    ownedIndex = env.GIT_INDEX_FILE;
    prepareSnapshotIndex(repository, env);
    git(repository, ["add", "--all", "--"], env);
    dropLiveDatabaseClusters(repository, env);
    const tree = git(repository, ["write-tree"], env).trim();
    if (!isAgentEditsSnapshotId(tree)) return null;
    const commit = git(
      repository,
      ["commit-tree", tree, "-m", "breadboard agent edits snapshot"],
      env,
    ).trim();
    if (!isAgentEditsSnapshotId(commit)) return null;
    git(repository, ["update-ref", `${SNAPSHOT_REF_PREFIX}/${commit}`, commit], env);
    return commit;
  } catch {
    return null;
  } finally {
    // These exact generated files belong only to this synchronous capture.
    // The user's index and any previous capture's index/lock are untouched.
    if (ownedIndex) for (const file of [ownedIndex, `${ownedIndex}.lock`]) {
      try { fs.unlinkSync(file); } catch { /* absent or still owned by a dying child */ }
    }
  }
}

// Build the receipt from the worker's reported write targets. Other changes
// between the snapshots (another chat, editor, or build) must survive Undo.
export function attributedAgentEdits(repository, before, after, targets) {
  if (!targets.size || !after || !before) return null;
  const normalize = file => {
    const relative = path.relative(repository, path.resolve(repository, file)).split(path.sep).join("/");
    return process.platform === "win32" ? relative.toLowerCase() : relative;
  };
  const allowed = new Set([...targets].map(normalize));
  const entries = [];
  for (const {file, afterMode, afterHash} of changedTreeEntries(repository, before, after)) {
    if (allowed.has(normalize(file))) entries.push(`${afterMode} ${afterHash}\t${file}\0`);
  }
  if (!entries.length) return null;
  const env = snapshotEnvironment(repository);
  try {
    git(repository, ["read-tree", before], env);
    gitWithInput(repository, ["update-index", "-z", "--index-info"], entries.join(""), env);
    const tree = git(repository, ["write-tree"], env).trim();
    const commit = git(repository, ["commit-tree", tree, "-m", "breadboard attributed edits"], env).trim();
    git(repository, ["update-ref", `${SNAPSHOT_REF_PREFIX}/${commit}`, commit], env);
    return { before, after: commit };
  } finally {
    for (const file of [env.GIT_INDEX_FILE, env.GIT_INDEX_FILE + ".lock"]) fs.rmSync(file, { force: true });
  }
}

function parseNumstat(raw) {
  const stats = new Map();
  for (const line of raw.split("\0")) {
    if (!line.trim()) continue;
    const [additions, deletions, ...rest] = line.split("\t");
    const filePath = rest.join("\t");
    if (!filePath) continue;
    const binary = additions === "-" || deletions === "-";
    stats.set(filePath, {
      additions: binary ? 0 : Number(additions) || 0,
      deletions: binary ? 0 : Number(deletions) || 0,
      binary,
    });
  }
  return stats;
}

export function summarizeLiveAgentEdits(repositoryPath, before, targets) {
  const repository = canonicalRepository(repositoryPath);
  if (!isAgentEditsSnapshotId(before)) throw new Error("The agent-edits baseline is invalid.");
  const caseKey = file => process.platform === "win32" ? file.toLowerCase() : file;
  const paths = new Map();
  for (const target of targets) {
    const absolute = path.resolve(repository, target);
    if (!pathWithin(repository, absolute) || samePath(repository, absolute)) continue;
    const relative = path.relative(repository, absolute).split(path.sep).join("/");
    try { canonicalFilePath(relative); } catch { continue; }
    paths.set(caseKey(relative), relative);
  }

  const summary = { filesChanged: 0, additions: 0, deletions: 0 };
  if (!paths.size) return summary;
  const env = snapshotEnvironment(repository);
  try {
    // Stage only reported paths in a disposable index seeded with the turn's
    // baseline. This includes untracked additions and keeps existing edits out.
    git(repository, ["read-tree", before], env);
    const pathspecs = [...paths.values()].map(file => process.platform === "win32"
      ? `:(icase,literal)${file}` : `:(literal)${file}`);
    const files = new Set();
    for (let i = 0; i < pathspecs.length; i += 32) {
      const candidates = git(repository, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...pathspecs.slice(i, i + 32)], env);
      for (const file of candidates.split("\0")) {
        if (paths.has(caseKey(file))) files.add(`:(literal)${file}`);
      }
    }
    if (!files.size) return summary;
    gitWithInput(repository, ["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], `${[...files].join("\0")}\0`, env);
    const stats = parseNumstat(git(repository, ["diff", "--cached", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", before, "--"], env));
    summary.filesChanged = stats.size;
    for (const stat of stats.values()) {
      summary.additions += stat.additions;
      summary.deletions += stat.deletions;
    }
    return summary;
  } finally {
    for (const file of [env.GIT_INDEX_FILE, `${env.GIT_INDEX_FILE}.lock`]) {
      try { fs.unlinkSync(file); } catch { /* the temporary index may be absent */ }
    }
  }
}

function parseNameStatus(raw) {
  const statuses = new Map();
  const fields = raw.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const code = fields[i], filePath = fields[i + 1];
    if (!filePath) continue;
    statuses.set(
      filePath,
      code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified",
    );
  }
  return statuses;
}

export function summarizeAgentEdits(repositoryPath, ref) {
  const repository = canonicalRepository(repositoryPath);
  if (!isAgentEditsSnapshotId(ref?.before) || !isAgentEditsSnapshotId(ref?.after)) {
    throw new Error("The agent-edits snapshot pair is invalid.");
  }
  const diff = (format) =>
    git(repository, ["diff", "--no-renames", "-z", format, ref.before, ref.after, "--"]);
  const stats = parseNumstat(diff("--numstat"));
  const statuses = parseNameStatus(diff("--name-status"));
  const files = [];
  for (const [filePath, status] of statuses) {
    const stat = stats.get(filePath) ?? { additions: 0, deletions: 0, binary: false };
    files.push({ path: filePath, status, ...stat });
  }
  files.sort(
    (left, right) =>
      right.additions + right.deletions - (left.additions + left.deletions) ||
      left.path.localeCompare(right.path),
  );
  return {
    files,
    filesChanged: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}

export function agentEditPatch(repositoryPath, ref, filePath) {
  const repository = canonicalRepository(repositoryPath);
  const canonicalFile = canonicalFilePath(filePath);
  const summary = summarizeAgentEdits(repository, ref);
  if (!summary.files.some((file) => file.path === canonicalFile)) {
    throw new Error("The requested file is not part of this agent run.");
  }
  return git(repository, [
    "diff",
    "--no-renames",
    "--no-color",
    ref.before,
    ref.after,
    "--",
    `:(literal)${canonicalFile}`,
  ]);
}

function* changedTreeEntries(repository, before, after) {
  const changes = git(repository, ["diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "-z", before, after]).split("\0");
  for (let i = 0; i + 1 < changes.length; i += 2) {
    const [beforeMode, afterMode, beforeHash, afterHash] = changes[i].slice(1).split(" ");
    yield { file: changes[i + 1], beforeMode, afterMode, beforeHash, afterHash };
  }
}

function readRegularWorktreeFile(repository, target) {
  let current = repository;
  for (const part of path.relative(repository, target).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return;
    if (current === target) {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_GIT_BUFFER) return;
      return { bytes: fs.readFileSync(target), mode: stat.mode & 0o777 };
    }
    if (!stat.isDirectory()) return;
  }
}

function matchesTreeFile(file, mode, hash, expectedMode, expectedHash) {
  if (!file) return expectedMode === "000000";
  return hash === expectedHash && (process.platform === "win32" || mode === expectedMode);
}

export function undoAgentEdits(repositoryPath, ref, signal) {
  const repository = canonicalRepository(repositoryPath);
  if (!isAgentEditsSnapshotId(ref?.before) || !isAgentEditsSnapshotId(ref?.after)) {
    throw new Error("The agent-edits snapshot pair is invalid.");
  }
  const restored = [];
  const skipped = [];
  for (const entry of changedTreeEntries(repository, ref.before, ref.after)) {
    signal?.throwIfAborted();
    try {
      if (undoTreeEntry(repository, ref.before, entry)) {
        restored.push(entry.file);
        continue;
      }
    } catch {
      // One unavailable or locked file must not prevent the rest of the undo.
    }
    skipped.push(entry.file);
  }
  return { restored, skipped };
}

function undoTreeEntry(repository, before, { file, beforeMode, afterMode, beforeHash, afterHash }) {
  if (![beforeMode, afterMode].every(mode => ["000000", "100644", "100755"].includes(mode))) return false;
  const target = path.resolve(repository, canonicalFilePath(file));
  if (!pathWithin(repository, target) || samePath(repository, target)) return false;
  const live = readRegularWorktreeFile(repository, target);
  if (live === undefined) return false;
  // Compare just the affected file using the same Git normalization as the
  // snapshot. An unrelated untracked folder can no longer block a revert.
  const hash = live ? git(repository, ["hash-object", `--path=${file}`, "--stdin"], undefined, live.bytes).trim() : null;
  const mode = live && (live.mode & 0o100) ? "100755" : "100644";
  if (matchesTreeFile(live, mode, hash, beforeMode, beforeHash)) return true;
  if (!matchesTreeFile(live, mode, hash, afterMode, afterHash)) return false;
  const bytes = beforeMode === "000000" ? null : checkoutBytes(repository, before, file);
  if (bytes) fs.mkdirSync(path.dirname(target), { recursive: true });
  const current = readRegularWorktreeFile(repository, target);
  if (live ? !current || current.mode !== live.mode || !current.bytes.equals(live.bytes) : current !== null) return false;
  if (bytes === null) {
    fs.unlinkSync(target);
    return true;
  }
  const temporary = path.join(path.dirname(target), `.breadboard-undo-${crypto.randomUUID()}.tmp`);
  const permissions = live?.mode ?? 0o644;
  const restoreMode = beforeMode === "100755" ? permissions | 0o111 : permissions & ~0o111;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: restoreMode });
    if (live && process.platform !== "win32") fs.chmodSync(temporary, restoreMode);
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return true;
}

function atomicArtifact(workspacePath, value) {
  const workspace = fs.realpathSync.native(path.resolve(workspacePath));
  const metadata = fs.lstatSync(workspace);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("The agent-edits Runtime workspace is unavailable.");
  }
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new Error("The agent-edits response exceeds its bounded artifact envelope.");
  }
  const target = path.join(workspace, "agent-edits-response.json");
  const pending = `${target}.pending.${process.pid}`;
  try {
    const descriptor = fs.openSync(pending, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(pending, target);
  } catch (error) {
    try {
      fs.rmSync(pending, { force: true });
    } catch {
      // Preserve the original artifact failure; Runtime workspace cleanup is
      // still authoritative for any pending file the host cannot unlink here.
    }
    throw error;
  }
  return {
    path: target,
    sizeBytes: bytes.byteLength,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  };
}

export async function executeAgentEditsOperation(launch, signal, progress) {
  const request = validateAgentEditsRequest(launch.request);
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  progress.checkpoint({ operation: request.operation, stage: "running" });
  // Let the worker consume a stop record published in response to this first
  // checkpoint before entering a synchronous Git command.
  await new Promise((resolve) => setTimeout(resolve, 25));
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const ref = { before: request.before, after: request.after };
  let response;
  if (request.operation === "patch") {
    response = {
      ok: true,
      path: request.filePath,
      patch: agentEditPatch(request.repositoryPath, ref, request.filePath),
    };
  } else if (request.operation === "undo") {
    response = { ok: true, ...undoAgentEdits(request.repositoryPath, ref, signal) };
  } else {
    const summary = summarizeAgentEdits(request.repositoryPath, ref);
    response = request.operation === "finalize"
      ? { ok: true, edits: { ...ref, ...summary } }
      : { ok: true, ...summary };
  }
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const artifact = atomicArtifact(launch.workspacePath, response);
  const relativePath = path.relative(launch.dataRoot, artifact.path).split(path.sep).join("/");
  if (!relativePath || relativePath.startsWith("../") || path.isAbsolute(relativePath)) {
    throw new Error("The agent-edits artifact escaped its Runtime data root.");
  }
  return {
    operation: request.operation,
    artifactRelativePath: relativePath,
    sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256,
    mediaType: "application/json",
  };
}
