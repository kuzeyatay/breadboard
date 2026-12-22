/**
 * File-lock-resilient atomic publication (Part 16) and per-garden build lock
 * (Part 17).
 *
 * Generation and repair happen entirely in the unsynchronized workspace.
 * Publication is the ONLY step that writes the repository garden, and it does so
 * atomically: the validated staging tree is copied into a sibling temp dir next
 * to the destination, verified, then swapped in while the previous published
 * version is retained until the swap succeeds. A Windows/OneDrive `EBUSY`/`EPERM`
 * lock is retried with exponential backoff; if it ultimately fails, the previous
 * published garden is left completely intact (never a half-old/half-new tree).
 */

import crypto from "node:crypto";
import os from "node:os";
import { externalRuntimeFilesystem as fs } from "./external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "./external-runtime-path.ts";
import { areGardenUserWritePaths, isGardenDocumentWritePath, mergeCurrentGardenUserContent } from "./garden-user-content.ts";
import { mergeConcurrentGardenChanges } from "./learn-concurrent-merge.ts";
import { durableGardenFileDigests } from "./learn-build-workspace.ts";
import { preserveLiveGardenPolicy } from "./learn-operator-policy.ts";
import { withTransientFileOpenRetry } from "./resilient-fs.ts";

export interface AtomicPromotionOptions {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_PROMOTION_OPTIONS: AtomicPromotionOptions = {
  maxAttempts: 8,
  initialDelayMs: 100,
  maxDelayMs: 3000,
};

export interface AtomicPromotionResult {
  promoted: boolean;
  destination: string;
  attempts: number;
  previousPreservedAt?: string;
  /** Durable file digests of the tree swapped in (merge-base publications only). */
  publishedDigests?: ReadonlyMap<string, string>;
  reason: string;
}

const LOCK_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function isLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code !== undefined && LOCK_ERROR_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function copyTreeSync(srcDir: string, destDir: string, link = false): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyTreeSync(src, dest, link);
    else if (entry.isFile()) {
      if (link) {
        try {
          fs.linkSync(src, dest);
          continue;
        } catch {
          // Cross-volume or unsupported: fall back to a real copy.
        }
      }
      fs.copyFileSync(src, dest);
    }
  }
}

/**
 * Publish a validated staging garden to its repository destination atomically,
 * retrying lock failures. On ultimate failure the previous published garden is
 * preserved untouched.
 */
export async function promoteStagingGarden(input: {
  stagingGardenDir: string;
  destinationGardenDir: string;
  verifyManifest?: (promotedDir: string) => boolean;
  /** Last-moment optimistic-concurrency check, run after the incoming tree is
   * ready and immediately before the destination is renamed. */
  verifyCurrentDestination?: (destinationDir: string) => boolean;
  /** Merge volatile append-only state (for example the event ledger) into the
   * already verified incoming tree immediately before the swap. */
  prepareIncomingForCommit?: (
    incomingDir: string,
    currentDestinationDir: string,
  ) => boolean;
  /** Hashes an exact operation owner into the retained backup name so startup
   * recovery never guesses which previous tree belongs to which job. */
  recoveryOwnerId?: string;
  /** Keep the previous tree after a successful swap so a caller can complete
   * a second transactional resource (for example SQLite) before discarding it. */
  retainPreviousUntilCallerCommit?: boolean;
  /** The staging tree is a throwaway copy the caller deletes afterwards, so
   * incoming may hard-link its files instead of copying the whole garden
   * again (halves the free disk a rollback needs). */
  linkDisposableStaging?: boolean;
  /** Modern Learn keeps its run lease while allowing independent user edits.
   * Only the final merge/swap takes the short content-write lease. */
  learnLease?: GardenLearnLease;
  refreshMergedNavigation?: (incomingDir: string) => void;
  /** Durable file digests of the live garden the candidate was built from.
   * With a `learn-output` lease, live changes made since then (uploads beside
   * Learn) are carried into the candidate instead of refusing publication. */
  concurrentMergeBase?: ReadonlyMap<string, string>;
  /** Called while another writer holds the content lease. Resolve true to
   * try again (after waiting, or after recovering a dead upload). */
  waitForContentWriter?: (conflict: GardenLearnLock) => Promise<boolean>;
  options?: Partial<AtomicPromotionOptions>;
}): Promise<AtomicPromotionResult> {
  const options = { ...DEFAULT_PROMOTION_OPTIONS, ...input.options };
  const destination = input.destinationGardenDir;
  const parent = path.dirname(destination);
  const base = path.basename(destination);
  // Validation resolves canonical /<garden-slug>/assets URLs from the garden
  // directory basename. Keep that logical basename inside a unique hidden
  // staging container so verification sees the same identity as publication.
  const incomingContainer = path.join(
    parent,
    `.${base}.incoming-${Date.now().toString(36)}`,
  );
  const incoming = path.join(incomingContainer, base);
  const recoveryOwnerSuffix = input.recoveryOwnerId
    ? `-${crypto.createHash("sha256").update(input.recoveryOwnerId).digest("hex").slice(0, 16)}`
    : "";
  const backup = path.join(
    parent,
    `.${base}.previous-${Date.now().toString(36)}${recoveryOwnerSuffix}`,
  );

  let attempts = 0;
  let lastError = "";
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    attempts = attempt;
    let contentLease: GardenLearnLease | undefined;
    try {
      // 1. Stage the complete tree in a sibling temp dir.
      fs.rmSync(incomingContainer, { recursive: true, force: true });
      copyTreeSync(input.stagingGardenDir, incoming, input.linkDisposableStaging);

      // 2. Verify the promoted-to-be tree before touching the destination.
      if (input.verifyManifest && !input.verifyManifest(incoming)) {
        fs.rmSync(incomingContainer, { recursive: true, force: true });
        return {
          promoted: false,
          destination,
          attempts,
          reason:
            "promoted tree failed manifest verification; destination untouched",
        };
      }

      // 3. Atomically swap: move the old dest aside, move incoming in. If the
      //    second move fails, restore the old dest so we never leave a
      //    half-old/half-new tree.
      if (input.learnLease?.lock.scope === "learn-output") {
        let acquired = acquireGardenContentLease(destination, { learnLease: input.learnLease });
        // An upload admitted beside Learn can run for a long time; waiting for
        // it must not spend the bounded retry attempts meant for lock races.
        while (!acquired.acquired && input.waitForContentWriter &&
            await input.waitForContentWriter(acquired.conflict)) {
          acquired = acquireGardenContentLease(destination, { learnLease: input.learnLease });
        }
        if (!acquired.acquired) throw Object.assign(new Error("Garden save is busy; retry publication."), { code: "EBUSY" });
        contentLease = acquired.lease;
      }
      const destExists = fs.existsSync(destination);
      if (
        destExists &&
        input.verifyCurrentDestination &&
        !input.verifyCurrentDestination(destination)
      ) {
        fs.rmSync(incomingContainer, { recursive: true, force: true });
        return {
          promoted: false,
          destination,
          attempts,
          reason: "destination changed while staging; destination untouched",
        };
      }
      if (
        destExists &&
        input.prepareIncomingForCommit &&
        !input.prepareIncomingForCommit(incoming, destination)
      ) {
        fs.rmSync(incomingContainer, { recursive: true, force: true });
        return {
          promoted: false,
          destination,
          attempts,
          reason:
            "incoming garden could not merge volatile state; destination untouched",
        };
      }
      if (destExists && contentLease && input.concurrentMergeBase) {
        const merged = mergeConcurrentGardenChanges({
          currentDir: destination,
          incomingDir: incoming,
          base: input.concurrentMergeBase,
          separateUserContent: true,
        });
        if (merged.conflicts.length > 0) {
          fs.rmSync(incomingContainer, { recursive: true, force: true });
          return {
            promoted: false,
            destination,
            attempts,
            reason: `garden changes made during this run conflict with it (${merged.conflicts.slice(0, 5).join("; ")}); destination untouched`,
          };
        }
      }
      if (destExists && contentLease) {
        mergeCurrentGardenUserContent(destination, incoming);
        input.refreshMergedNavigation?.(incoming);
        const contentOwnership = contentLease.confirmOwnership();
        const learnOwnership = input.learnLease!.confirmOwnership();
        if (contentOwnership === "lost" || learnOwnership === "lost") {
          throw new Error("Garden save lost ownership before publication.");
        }
        if (contentOwnership !== "owned" || learnOwnership !== "owned") {
          // A busy lock-transition guard is transient: retry the attempt.
          throw Object.assign(new Error("Garden lease ownership was momentarily unconfirmable; retrying publication."), { code: "EBUSY" });
        }
      }
      // This must follow all candidate verification/merge callbacks and run on
      // every retry. A retained candidate is never authority for live policy.
      preserveLiveGardenPolicy(destination, incoming);
      // What is about to go live, so a later restore of the previous tree can
      // carry uploads written after this swap instead of discarding them.
      const publishedDigests = input.concurrentMergeBase && contentLease
        ? durableGardenFileDigests(incoming, true)
        : undefined;
      if (destExists) fs.renameSync(destination, backup);
      try {
        fs.renameSync(incoming, destination);
      } catch (swapError) {
        if (destExists) {
          let restoreError = "";
          let restored = false;
          for (
            let restoreAttempt = 1;
            restoreAttempt <= options.maxAttempts;
            restoreAttempt += 1
          ) {
            try {
              fs.renameSync(backup, destination);
              restored = true;
              break;
            } catch (error) {
              restoreError =
                error instanceof Error ? error.message : String(error);
              if (restoreAttempt < options.maxAttempts) {
                const delay = Math.min(
                  options.maxDelayMs,
                  options.initialDelayMs * 2 ** (restoreAttempt - 1),
                );
                await sleep(delay);
              }
            }
          }
          if (!restored) {
            // Never start another promotion attempt while the old destination
            // is displaced. Doing so could install the incoming tree and lose
            // the caller's only rollback pointer.
            try {
              fs.rmSync(incomingContainer, { recursive: true, force: true });
            } catch {
              /* preserve backup */
            }
            return {
              promoted: false,
              destination,
              attempts,
              previousPreservedAt: backup,
              reason:
                `promotion swap failed and the previous garden could not be restored; ` +
                `the previous tree remains at ${backup}. Swap error: ${
                  swapError instanceof Error
                    ? swapError.message
                    : String(swapError)
                }. Restore error: ${restoreError}`,
            };
          }
        }
        throw swapError;
      }

      try {
        fs.rmdirSync(incomingContainer);
      } catch {
        /* empty staging container is harmless */
      }

      // 4. Success: retain the previous version until the swap succeeded, then
      //    clean it up best-effort.
      let previousPreservedAt: string | undefined;
      if (destExists) {
        previousPreservedAt = backup;
        if (!input.retainPreviousUntilCallerCommit) {
          try {
            fs.rmSync(backup, { recursive: true, force: true });
            previousPreservedAt = undefined;
          } catch {
            /* keep backup */
          }
        }
      }
      return {
        promoted: true,
        destination,
        attempts,
        previousPreservedAt,
        publishedDigests,
        reason: `promoted staging garden to ${destination} on attempt ${attempt}`,
      };
    } catch (error) {
      contentLease?.release();
      contentLease = undefined;
      lastError = error instanceof Error ? error.message : String(error);
      // Clean the incoming temp dir before retrying.
      try {
        fs.rmSync(incomingContainer, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      if (!isLockError(error) || attempt === options.maxAttempts) break;
      const delay = Math.min(
        options.maxDelayMs,
        options.initialDelayMs * 2 ** (attempt - 1),
      );
      await sleep(delay);
    } finally {
      contentLease?.release();
    }
  }
  // Ensure the destination is intact (restore from backup if the swap half-ran).
  let previousPreservedAt: string | undefined;
  try {
    if (!fs.existsSync(destination) && fs.existsSync(backup)) {
      fs.renameSync(backup, destination);
    }
  } catch {
    if (fs.existsSync(backup)) previousPreservedAt = backup;
  }
  const destinationRestored = fs.existsSync(destination);
  return {
    promoted: false,
    destination,
    attempts,
    previousPreservedAt,
    reason: destinationRestored
      ? "promotion failed after " +
        attempts +
        " attempt(s); previous published garden restored. Last error: " +
        lastError
      : "promotion failed after " +
        attempts +
        " attempt(s); destination recovery is required" +
        (previousPreservedAt ? " from " + previousPreservedAt : "") +
        ". Last error: " +
        lastError,
  };
}

// ---------------------------------------------------------------------------
// Per-garden build lock (Part 17)
// ---------------------------------------------------------------------------

export interface GardenLearnLock {
  gardenSlug: string;
  jobId: string;
  buildId: string;
  acquiredAt: string;
  heartbeatAt: string;
  /** Fencing token for this particular ownership period. */
  leaseId?: string;
  /** Normalized relative path for a single-page content writer. */
  documentPath?: string;
  /** Absent on old workers: they retain exclusive access until they finish. */
  scope?: "learn-output";
  /** Optional process-bound extension used by a blocked finite mutation worker. */
  processId?: number;
  hostname?: string;
  processBoundExpiresAt?: string;
  /** Exact durable stores needed before a crashed ingestion can be replaced. */
  ingestionRecovery?: { registryRoot: string; runtimeJobsRoot: string };
}

const LEGACY_LOCK_REL = ".breadboard/learn-build.lock.json";
const STABLE_LOCK_SUFFIX = ".learn-build.lock.json";
/** A lock whose heartbeat is older than this is considered stale. */
export const LOCK_STALE_MS = 5 * 60 * 1000;
/** Auto-renew well before the stale boundary, leaving room for transient I/O. */
export const DEFAULT_LOCK_HEARTBEAT_INTERVAL_MS = Math.floor(LOCK_STALE_MS / 3);
export const MAX_PROCESS_BOUND_STALE_MS = 24 * 60 * 60 * 1000;

const MUTATION_GUARD_SUFFIX = ".guard";
const MUTATION_GUARD_RECORD = "owner.json";
const MUTATION_GUARD_STALE_MS = 30 * 1000;
const MUTATION_GUARD_WAIT_MS = 250;
const MUTATION_GUARD_RETRY_MS = 5;

interface LockOwner {
  gardenSlug: string;
  jobId: string;
  buildId: string;
}

interface ProcessBoundLockOwner {
  processId: number;
  hostname: string;
  expiresAt: string;
}

interface LockMutationGuard {
  token: string;
  owner: LockOwner;
  acquiredAt: string;
  processId: number;
  hostname: string;
}

export interface GardenLearnLeaseOptions {
  scope?: GardenLearnLock["scope"];
  /** Defaults to one third of LOCK_STALE_MS. Must remain below that limit. */
  heartbeatIntervalMs?: number;
  /** Primarily useful for deterministic tests. */
  now?: () => number;
  /**
   * Secret fencing token required to resume an already-owned fresh lease.
   * Omit for every new operation; matching job/build identifiers alone never
   * prove ownership.
   */
  resumeLeaseId?: string;
  /** Called once if a heartbeat proves that ownership has been lost. */
  onLeaseLost?: (conflict: GardenLearnLock | null) => void;
  /**
   * Keep a live local owner authoritative beyond the heartbeat stale window.
   * This is reserved for finite workers whose event loop can be synchronously
   * blocked; the absolute expiry keeps abandoned PID-reuse cases bounded.
   */
  processBoundStaleMs?: number;
  /**
   * Refuse to replace an expired/dead process-bound owner. Ordinary Garden
   * writers use this so only journal recovery can cross an ingestion crash.
   */
  refuseStaleProcessBoundTakeover?: boolean;
  ingestionRecovery?: GardenLearnLock["ingestionRecovery"];
  /** Only upload journal recovery may retire a dead upload's content record;
   * every other writer (including Learn's own recovery sweep) must wait. */
  recoverStaleIngestionContent?: boolean;
}

export type GardenLearnLeaseOwnership = "owned" | "lost" | "uncertain";

export interface GardenLearnLease {
  readonly lock: GardenLearnLock;
  readonly lost: boolean;
  /** Parallel page saves reserve the shared navigation files through release. */
  tryReserveIndex?(): boolean;
  /**
   * Confirm this exact fenced lease without collapsing a transient lock read or
   * mutation-guard collision into definitive ownership loss.
   */
  confirmOwnership(): GardenLearnLeaseOwnership;
  /**
   * Renew immediately, for example at an orchestration phase boundary.
   * Returns true only after the fenced heartbeat is durably committed.
   */
  heartbeat(): boolean;
  /** Stop the timer and release only if this exact fenced lease still owns it. */
  release(): boolean;
  /** Stop renewing without admitting another writer after failed recovery. */
  abandon(): void;
}

export type GardenLearnLockResult =
  | { acquired: true; lock: GardenLearnLock }
  | { acquired: false; conflict: GardenLearnLock };

export type GardenLearnLeaseResult =
  | { acquired: true; lease: GardenLearnLease }
  | { acquired: false; conflict: GardenLearnLock };

function lockPath(gardenDir: string): string {
  const garden = path.resolve(gardenDir);
  // Publication renames the entire garden directory. Keeping the canonical
  // lease beside it ensures ownership remains visible throughout that swap.
  return path.join(
    path.dirname(garden),
    `.${path.basename(garden)}${STABLE_LOCK_SUFFIX}`,
  );
}

function legacyLockPath(gardenDir: string): string {
  return path.join(gardenDir, ...LEGACY_LOCK_REL.split("/"));
}

function mutationGuardPath(gardenDir: string): string {
  return `${lockPath(gardenDir)}${MUTATION_GUARD_SUFFIX}`;
}

function contentLockPath(gardenDir: string): string {
  return `${lockPath(gardenDir)}.content`;
}

interface ContentWriter extends GardenLearnLock {
  indexing?: boolean;
}

// Keep the single-owner file format for uploads, publication and legacy writers.
// Only exact page replacements can share it. Every transition, including removal
// of a crashed peer, happens under the same guard as whole-garden acquisition.
function readContentWriters(gardenDir: string, now: number): ContentWriter[] | null {
  const state = readLockFileState(contentLockPath(gardenDir));
  if (state.status === "missing") return [];
  if (state.status === "uncertain") return null;
  const { otherWriters = [], ...first } = state.lock as ContentWriter & { otherWriters?: ContentWriter[] };
  if (!Array.isArray(otherWriters) || !otherWriters.every(isGardenLearnLock)) return null;
  const writers = [first, ...otherWriters];
  if ((otherWriters.length || first.documentPath !== undefined) && !writers.every(writer =>
    writer.buildId === "garden-save" && typeof writer.documentPath === "string" && writer.documentPath &&
    writer.leaseId && !writer.ingestionRecovery && (writer.indexing === undefined || writer.indexing === true))) return null;
  if (!fs.existsSync(gardenDir)) return writers;
  // Only journal recovery can retire a dead upload.
  return writers.filter(writer => writer.ingestionRecovery || lockIsFresh(writer, now));
}

function writeContentWriters(gardenDir: string, writers: ContentWriter[], token: string): void {
  if (!writers.length) {
    fs.unlinkSync(contentLockPath(gardenDir));
    return;
  }
  const [first, ...otherWriters] = writers;
  const record = otherWriters.length ? { ...first, otherWriters } : first;
  writeGardenLearnLock(gardenDir, record, token, true);
}

/** Multi-file operations and Learn commits remain exclusive. */
export function acquireGardenContentLease(gardenDir: string, input: {
  paths?: readonly string[];
  singleDocument?: boolean;
  learnLease?: GardenLearnLease;
  /**
   * A document upload admitted beside a running Learn build. It may write any
   * garden path, only while a fresh `learn-output` Learn lease is held, and
   * Learn's publication carries its files into the new garden.
   */
  ingestion?: {
    jobId: string;
    processBoundStaleMs: number;
    ingestionRecovery?: GardenLearnLock["ingestionRecovery"];
    /** Journal recovery replacing a dead upload's record. */
    recoverStale?: boolean;
  };
}): GardenLearnLeaseResult {
  const owner = {
    gardenSlug: path.basename(gardenDir),
    jobId: input.ingestion?.jobId ?? `content:${crypto.randomUUID()}`,
    buildId: input.ingestion ? `mutation-${crypto.randomUUID()}` : "garden-save",
  };
  const guard = acquireMutationGuard(gardenDir, owner, input.singleDocument ? 0 : undefined);
  if (!guard) return { acquired: false, conflict: transientConflict(gardenDir, owner, Date.now()) };
  let lock: ContentWriter;
  try {
    const now = Date.now();
    const active = readGardenLearnLockState(gardenDir);
    const writers = readContentWriters(gardenDir, now);
    if (!writers || active.status === "uncertain") {
      return { acquired: false, conflict: transientConflict(gardenDir, owner, now) };
    }
    let documentPath: string | undefined;
    if (input.singleDocument) {
      if (input.ingestion || input.learnLease || input.paths?.length !== 1 ||
          !isGardenDocumentWritePath(gardenDir, input.paths[0])) {
        throw new Error("Invalid Garden document path.");
      }
      documentPath = input.paths[0].replace(/\\/g, "/").normalize("NFC").toLowerCase();
    }
    const conflict = writers.find(writer =>
      !documentPath || !writer.documentPath || writer.documentPath === documentPath);
    if (conflict) {
      if (!input.ingestion?.recoverStale || !conflict.ingestionRecovery ||
          lockIsFresh(conflict, now) || !fs.existsSync(gardenDir)) {
        return { acquired: false, conflict };
      }
      writers.length = 0;
    }
    if (input.ingestion) {
      if (active.status !== "found" || active.lock.scope !== "learn-output" || !lockIsFresh(active.lock, now)) {
        return { acquired: false, conflict: active.status === "found" ? active.lock : transientConflict(gardenDir, owner, now) };
      }
    } else if (input.learnLease) {
      if (input.learnLease.lost || active.status !== "found" ||
          active.lock.scope !== "learn-output" || active.lock.leaseId !== input.learnLease.lock.leaseId) {
        return { acquired: false, conflict: active.status === "found" ? active.lock : transientConflict(gardenDir, owner, now) };
      }
    } else {
      const running = active.status === "found" &&
        (active.lock.processId !== undefined || active.lock.ingestionRecovery || lockIsFresh(active.lock, now));
      // Learn only merges independent user folders. Managed inputs and generated
      // lessons must still wait for the run, even for single-file replacements.
      if (!fs.existsSync(gardenDir) || (running && active.lock.scope !== "learn-output") ||
          ((!documentPath || running) && !areGardenUserWritePaths(gardenDir, input.paths ?? []))) {
        return { acquired: false, conflict: active.status === "found" ? active.lock : transientConflict(gardenDir, owner, now) };
      }
    }
    lock = { ...owner, acquiredAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString(),
      ...(documentPath ? { documentPath } : {}),
      leaseId: crypto.randomUUID(), processId: process.pid, hostname: os.hostname(),
      processBoundExpiresAt: new Date(now + (input.ingestion?.processBoundStaleMs ?? 30 * 60_000)).toISOString(),
      ...(input.ingestion?.ingestionRecovery ? { ingestionRecovery: input.ingestion.ingestionRecovery } : {}) };
    writeContentWriters(gardenDir, [...writers, lock], guard.token);
  } finally {
    releaseMutationGuard(gardenDir, guard.token);
  }
  let released = false;
  let lost = false;
  const transition = (release: boolean, reserveIndex = false): GardenLearnLeaseOwnership => {
    if (released || lost) return "lost";
    if (!release && Date.now() >= Date.parse(lock.processBoundExpiresAt!)) { lost = true; return "lost"; }
    const guard = acquireMutationGuard(gardenDir, owner, lock.documentPath ? 0 : undefined);
    if (!guard) return "uncertain";
    try {
      const writers = readContentWriters(gardenDir, Date.now());
      if (!writers) return "uncertain";
      const index = writers.findIndex(writer => writer.leaseId === lock.leaseId);
      if (index < 0) { lost = true; return "lost"; }
      if (reserveIndex && writers.some((writer, i) => i !== index && writer.indexing)) return "uncertain";
      if (release) {
        writers.splice(index, 1);
      } else {
        writers[index] = { ...lock, heartbeatAt: new Date().toISOString(), ...(reserveIndex ? { indexing: true } : {}) };
      }
      writeContentWriters(gardenDir, writers, guard.token);
      if (release) released = true;
      else lock = writers[index];
      return "owned";
    } finally { releaseMutationGuard(gardenDir, guard.token); }
  };
  const release = (): boolean => {
    const status = transition(true);
    if (status === "uncertain") {
      const retry = setTimeout(release, 100);
      retry.unref?.();
    }
    return status === "owned";
  };
  return { acquired: true, lease: {
    get lock() { return lock; }, get lost() { return lost; },
    ...(lock.documentPath ? { tryReserveIndex: () => transition(false, true) === "owned" } : {}),
    confirmOwnership: () => transition(false), heartbeat: () => transition(false) === "owned",
    release, abandon: () => { released = true; },
  } };
}

function isGardenLearnLock(value: unknown): value is GardenLearnLock {
  if (!value || typeof value !== "object") return false;
  const lock = value as Partial<GardenLearnLock>;
  return (
    typeof lock.gardenSlug === "string" &&
    typeof lock.jobId === "string" &&
    typeof lock.buildId === "string" &&
    typeof lock.acquiredAt === "string" &&
    typeof lock.heartbeatAt === "string" &&
    (lock.leaseId === undefined || typeof lock.leaseId === "string") &&
    (lock.scope === undefined || lock.scope === "learn-output") &&
    (lock.ingestionRecovery === undefined ||
      (lock.ingestionRecovery !== null &&
        typeof lock.ingestionRecovery.registryRoot === "string" &&
        path.isAbsolute(lock.ingestionRecovery.registryRoot) &&
        typeof lock.ingestionRecovery.runtimeJobsRoot === "string" &&
        path.isAbsolute(lock.ingestionRecovery.runtimeJobsRoot))) &&
    ((lock.processId === undefined &&
      lock.hostname === undefined &&
      lock.processBoundExpiresAt === undefined) ||
      (Number.isSafeInteger(lock.processId) &&
        Number(lock.processId) > 0 &&
        typeof lock.hostname === "string" &&
        typeof lock.processBoundExpiresAt === "string" &&
        Number.isFinite(Date.parse(lock.processBoundExpiresAt))))
  );
}

type GardenLearnLockRead =
  | { status: "found"; lock: GardenLearnLock }
  | { status: "missing" }
  | { status: "uncertain" };

function readLockFileStateOnce(filePath: string): GardenLearnLockRead {
  let serialized: string;
  try {
    serialized = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
      ? { status: "missing" }
      : { status: "uncertain" };
  }
  try {
    const parsed: unknown = JSON.parse(serialized);
    return isGardenLearnLock(parsed)
      ? { status: "found", lock: parsed }
      : { status: "uncertain" };
  } catch {
    return { status: "uncertain" };
  }
}

function readLockFileState(filePath: string): GardenLearnLockRead {
  // An "uncertain" read of an old lock lets an acquirer delete it as corrupt.
  // On Windows a scanner or a concurrent rename makes a valid lock briefly
  // unreadable, and a process-bound lock of a busy worker is legitimately old,
  // so one transient read could erase a live worker's garden (2026-09-23).
  let state = readLockFileStateOnce(filePath);
  for (let attempt = 0; state.status === "uncertain" && attempt < 4; attempt += 1) {
    sleepSync(15);
    state = readLockFileStateOnce(filePath);
  }
  return state;
}

function readLockFile(filePath: string): GardenLearnLock | null {
  const result = readLockFileState(filePath);
  return result.status === "found" ? result.lock : null;
}

export function readGardenLearnLock(gardenDir: string): GardenLearnLock | null {
  return (
    readLockFile(lockPath(gardenDir)) ?? readLockFile(legacyLockPath(gardenDir))
  );
}

function readGardenLearnLockState(gardenDir: string): GardenLearnLockRead {
  const stable = readLockFileState(lockPath(gardenDir));
  // A malformed or temporarily unreadable stable lock may be hiding a newer
  // fencing token. Never fall back to legacy state unless stable storage is
  // definitely absent.
  return stable.status === "missing"
    ? readLockFileState(legacyLockPath(gardenDir))
    : stable;
}

/** Guard tokens this process currently holds. A guard naming this process but
 * absent here was leaked by a release that could not complete. */
const heldMutationGuardTokens = new Set<string>();

function readMutationGuardRecord(gardenDir: string): string | null {
  // Windows can refuse a read while a scanner has the fresh owner file open,
  // and a concurrent creator may not have written it yet. Treating either as
  // "no guard" made release skip removal and leak the guard (2026-09-23).
  for (let attempt = 0; ; attempt += 1) {
    try {
      const serialized = fs.readFileSync(
        path.join(mutationGuardPath(gardenDir), MUTATION_GUARD_RECORD),
        "utf-8",
      );
      JSON.parse(serialized);
      return serialized;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" || attempt >= 4) return null;
      sleepSync(10);
    }
  }
}

function readMutationGuard(gardenDir: string): LockMutationGuard | null {
  try {
    const serialized = readMutationGuardRecord(gardenDir);
    if (serialized === null) return null;
    const parsed = JSON.parse(serialized) as Partial<LockMutationGuard>;
    if (
      typeof parsed.token !== "string" ||
      typeof parsed.acquiredAt !== "string" ||
      typeof parsed.processId !== "number" ||
      typeof parsed.hostname !== "string" ||
      !parsed.owner ||
      typeof parsed.owner.gardenSlug !== "string" ||
      typeof parsed.owner.jobId !== "string" ||
      typeof parsed.owner.buildId !== "string"
    )
      return null;
    return parsed as LockMutationGuard;
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  const signal = new Int32Array(
    new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  );
  Atomics.wait(signal, 0, 0, ms);
}

function guardAgeMs(gardenDir: string, now: number): number {
  const guard = readMutationGuard(gardenDir);
  const acquired = guard ? Date.parse(guard.acquiredAt) : Number.NaN;
  if (Number.isFinite(acquired)) return now - acquired;
  try {
    return now - fs.statSync(mutationGuardPath(gardenDir)).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

/**
 * Recover an abandoned transition guard by atomically moving it out of the
 * canonical name. The guard is deliberately short-lived and never spans user
 * or model work; a 30-second-old guard therefore indicates a crashed process.
 */
function recoverStaleMutationGuard(gardenDir: string, now: number): boolean {
  const guardDir = mutationGuardPath(gardenDir);
  if (guardAgeMs(gardenDir, now) < MUTATION_GUARD_STALE_MS) return false;
  const existing = readMutationGuard(gardenDir);
  // A guard is held only across a synchronous lock transition, so one this
  // process owns but no longer tracks, 30 s on, was leaked by its own failed
  // release. Otherwise it blocks every writer until this process exits.
  const leakedByThisProcess = Boolean(
    existing &&
      existing.hostname === os.hostname() &&
      existing.processId === process.pid &&
      !heldMutationGuardTokens.has(existing.token),
  );
  if (
    !leakedByThisProcess &&
    existing?.hostname === os.hostname() &&
    Number.isInteger(existing.processId) &&
    localProcessIsAlive(existing.processId)
  )
    return false;
  const abandoned = `${guardDir}.abandoned-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.renameSync(guardDir, abandoned);
    fs.rmSync(abandoned, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function localProcessIsAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    // A permissions failure still proves that the process exists.
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** Serialize every lock read/check/write transition with an atomic mkdir. */
function acquireMutationGuard(
  gardenDir: string,
  owner: LockOwner,
  waitMs = MUTATION_GUARD_WAIT_MS,
): LockMutationGuard | null {
  const guardDir = mutationGuardPath(gardenDir);
  fs.mkdirSync(path.dirname(guardDir), { recursive: true });
  const deadline = Date.now() + waitMs;
  while (true) {
    const guard: LockMutationGuard = {
      token: crypto.randomUUID(),
      owner,
      acquiredAt: new Date().toISOString(),
      processId: process.pid,
      hostname: os.hostname(),
    };
    try {
      fs.mkdirSync(guardDir);
      try {
        fs.writeFileSync(
          path.join(guardDir, MUTATION_GUARD_RECORD),
          `${JSON.stringify(guard, null, 2)}\n`,
          { flag: "wx" },
        );
      } catch (error) {
        fs.rmSync(guardDir, { recursive: true, force: true });
        throw error;
      }
      heldMutationGuardTokens.add(guard.token);
      return guard;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST")
        throw error;
    }

    if (recoverStaleMutationGuard(gardenDir, Date.now())) continue;
    if (Date.now() >= deadline) return null;
    sleepSync(MUTATION_GUARD_RETRY_MS);
  }
}

function releaseMutationGuard(gardenDir: string, token: string): void {
  heldMutationGuardTokens.delete(token);
  // A delayed owner must never remove a newer owner's guard after recovery.
  if (readMutationGuard(gardenDir)?.token !== token) return;
  fs.rmSync(mutationGuardPath(gardenDir), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 20,
  });
}

function ownsMutationGuard(gardenDir: string, token: string): boolean {
  return readMutationGuard(gardenDir)?.token === token;
}

function writeGardenLearnLock(
  gardenDir: string,
  lock: GardenLearnLock,
  mutationGuardToken: string,
  contentOnly = false,
): void {
  const abs = contentOnly ? contentLockPath(gardenDir) : lockPath(gardenDir);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const temporary = `${abs}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(lock, null, 2)}\n`, {
      flag: "wx",
    });
    // Readers observe either the old complete JSON or the new complete JSON.
    withTransientFileOpenRetry(() => {
      if (!ownsMutationGuard(gardenDir, mutationGuardToken)) {
        throw new Error("Learn lock transition ownership was lost before commit");
      }
      fs.renameSync(temporary, abs);
    }, { retryDelaysMs: [10, 25, 50] });
    // Upgrade a pre-hardening in-garden lock only after the stable sibling has
    // committed, so a crash can never leave ownership invisible.
    try {
      if (!contentOnly) fs.rmSync(legacyLockPath(gardenDir), { recursive: true, force: true });
    } catch {
      // Stable ownership is already committed and always takes precedence.
    }
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* best effort */
    }
  }
}

function lockIsFresh(lock: GardenLearnLock, now: number): boolean {
  const processBoundExpiry = Date.parse(lock.processBoundExpiresAt ?? "");
  const localProcessBoundOwner = Boolean(
    lock.hostname === os.hostname() &&
      Number.isSafeInteger(lock.processId) &&
      Number(lock.processId) > 0 &&
      Number.isFinite(processBoundExpiry),
  );
  if (localProcessBoundOwner) {
    // A process-bound lease is specifically for synchronously blocked local
    // workers. Process death is stronger evidence than a recently persisted
    // heartbeat, so crash recovery does not wait out the ordinary five-minute
    // stale window. Its absolute expiry bounds PID reuse and leaked live owners.
    return (
      now < processBoundExpiry && localProcessIsAlive(Number(lock.processId))
    );
  }
  const heartbeat = Date.parse(lock.heartbeatAt);
  return Number.isFinite(heartbeat) && now - heartbeat < LOCK_STALE_MS;
}

function sameLockOwner(lock: GardenLearnLock, owner: LockOwner): boolean {
  return (
    lock.gardenSlug === owner.gardenSlug &&
    lock.jobId === owner.jobId &&
    lock.buildId === owner.buildId
  );
}

function transientConflict(
  gardenDir: string,
  owner: LockOwner,
  now: number,
): GardenLearnLock {
  const existing = readGardenLearnLock(gardenDir);
  if (existing) return existing;
  const guard = readMutationGuard(gardenDir);
  const timestamp = guard?.acquiredAt ?? new Date(now).toISOString();
  return {
    gardenSlug: guard?.owner.gardenSlug ?? owner.gardenSlug,
    jobId: guard?.owner.jobId ?? "lock-transition",
    buildId: guard?.owner.buildId ?? "lock-transition",
    acquiredAt: timestamp,
    heartbeatAt: timestamp,
    leaseId: guard?.token,
  };
}

function unreadableLockConflict(
  gardenDir: string,
  owner: LockOwner,
  now: number,
  mutationGuardToken: string,
  candidatePath: string,
): GardenLearnLock | null {
  try {
    const modifiedAt = fs.statSync(candidatePath).mtimeMs;
    // A process-bound owner stops touching its lock while synchronously busy;
    // an unreadable lock that still names a live local process is held.
    let namesLiveProcess = false;
    try {
      const raw = fs.readFileSync(candidatePath, "utf-8");
      const processId = Number(/"processId"\s*:\s*(\d+)/.exec(raw)?.[1]);
      const hostname = /"hostname"\s*:\s*"([^"]*)"/.exec(raw)?.[1];
      namesLiveProcess = hostname === os.hostname() && Number.isSafeInteger(processId) &&
        processId > 0 && localProcessIsAlive(processId);
    } catch {
      /* unreadable: fall through to the age rule */
    }
    if (!namesLiveProcess && now - modifiedAt >= LOCK_STALE_MS) {
      if (ownsMutationGuard(gardenDir, mutationGuardToken)) {
        fs.rmSync(candidatePath, { force: true });
        return null;
      }
    }
    const timestamp = new Date(modifiedAt).toISOString();
    return {
      gardenSlug: owner.gardenSlug,
      jobId: "unreadable-lock",
      buildId: "unreadable-lock",
      acquiredAt: timestamp,
      heartbeatAt: timestamp,
    };
  } catch {
    return null;
  }
}

/**
 * Try to acquire the per-garden build lock. Only one generation/publication job
 * may own a garden at a time. A second job is refused unless the existing lock
 * is stale (heartbeat expired). Returns the lock on success or a conflict.
 */
function acquireGardenLearnLockInternal(
  gardenDir: string,
  owner: LockOwner,
  now: number,
  expectedLeaseId: string | undefined,
  processBoundOwner?: ProcessBoundLockOwner,
  refuseStaleProcessBoundTakeover = false,
  ingestionRecovery?: GardenLearnLock["ingestionRecovery"],
  scope?: GardenLearnLock["scope"],
  recoverStaleIngestionContent = false,
): GardenLearnLockResult {
  const guard = acquireMutationGuard(gardenDir, owner);
  if (!guard)
    return {
      acquired: false,
      conflict: transientConflict(gardenDir, owner, now),
    };
  try {
    // A note save may outlive the Learn run that admitted it. New exclusive
    // writers must still wait for that save, including during lease takeover.
    const writers = readContentWriters(gardenDir, now);
    const writing = writers?.[0];
    // readContentWriters has already discarded stale page records. Do not
    // recheck just the first PID here: it can exit while a peer is still live.
    const staleIngestionContent = writing?.ingestionRecovery && !lockIsFresh(writing, now);
    if (expectedLeaseId === undefined && (!writers || (writing &&
        (!staleIngestionContent || !fs.existsSync(gardenDir))))) {
      return { acquired: false, conflict: writing ?? transientConflict(gardenDir, owner, now) };
    }
    // An upload admitted beside Learn that died mid-write left files only its
    // journal can undo. Only journal recovery may take over from it. A Learn
    // run resuming its own lease may continue: its publication waits for and
    // recovers the dead upload before swapping anything.
    if (staleIngestionContent && !recoverStaleIngestionContent && expectedLeaseId === undefined) {
      return { acquired: false, conflict: writing };
    }
    let existing = readLockFile(lockPath(gardenDir));
    if (!existing) {
      const unreadable = unreadableLockConflict(
        gardenDir,
        owner,
        now,
        guard.token,
        lockPath(gardenDir),
      );
      if (unreadable) return { acquired: false, conflict: unreadable };
      existing = readLockFile(legacyLockPath(gardenDir));
      if (!existing) {
        const unreadableLegacy = unreadableLockConflict(
          gardenDir,
          owner,
          now,
          guard.token,
          legacyLockPath(gardenDir),
        );
        if (unreadableLegacy)
          return { acquired: false, conflict: unreadableLegacy };
      }
    }
    const matchingOwner = existing ? sameLockOwner(existing, owner) : false;
    const authenticatedResume = Boolean(
      existing?.leaseId &&
        matchingOwner &&
        expectedLeaseId === existing.leaseId,
    );
    const legacyMigration = Boolean(
      existing && matchingOwner && !existing.leaseId,
    );
    const staleProcessBoundOwner = Boolean(
      existing?.processId !== undefined && !lockIsFresh(existing, now),
    );

    if (expectedLeaseId !== undefined && !authenticatedResume) {
      // A resume request is capability-authenticated. Never silently turn a
      // bad token into a new acquisition, even when the observed lock is old.
      return {
        acquired: false,
        conflict: existing ?? transientConflict(gardenDir, owner, now),
      };
    }
    if (
      existing &&
      staleProcessBoundOwner &&
      refuseStaleProcessBoundTakeover &&
      !authenticatedResume &&
      !legacyMigration
    ) {
      return { acquired: false, conflict: existing };
    }
    if (
      existing &&
      !authenticatedResume &&
      !legacyMigration &&
      lockIsFresh(existing, now)
    ) {
      // Fresh leases are deliberately non-reentrant. Job/build IDs are often
      // deterministic and can be repeated by concurrent recovery processes.
      return { acquired: false, conflict: existing };
    }

    const continuingLease =
      authenticatedResume || legacyMigration ? existing : null;
    const lock: GardenLearnLock = {
      gardenSlug: owner.gardenSlug,
      jobId: owner.jobId,
      buildId: owner.buildId,
      acquiredAt: continuingLease
        ? continuingLease.acquiredAt
        : new Date(now).toISOString(),
      heartbeatAt: new Date(now).toISOString(),
      // A stale normal acquisition is a new ownership period, even if its
      // public owner fields happen to match the previous job.
      leaseId: continuingLease?.leaseId ?? crypto.randomUUID(),
      ...(continuingLease?.scope || scope ? { scope: continuingLease?.scope ?? scope } : {}),
      ...(continuingLease?.ingestionRecovery || ingestionRecovery
        ? { ingestionRecovery: continuingLease?.ingestionRecovery ?? ingestionRecovery }
        : {}),
      ...(continuingLease?.processId !== undefined
        ? {
            processId: continuingLease.processId,
            hostname: continuingLease.hostname,
            processBoundExpiresAt: continuingLease.processBoundExpiresAt,
          }
        : processBoundOwner
          ? {
              processId: processBoundOwner.processId,
              hostname: processBoundOwner.hostname,
              processBoundExpiresAt: processBoundOwner.expiresAt,
            }
          : {}),
    };
    writeGardenLearnLock(gardenDir, lock, guard.token);
    // Recovery now owns the dead upload's rollback under the exclusive lock.
    // A resuming Learn run leaves the record for recovery to find.
    if (staleIngestionContent && recoverStaleIngestionContent) {
      fs.rmSync(contentLockPath(gardenDir), { force: true });
    }
    return { acquired: true, lock };
  } finally {
    releaseMutationGuard(gardenDir, guard.token);
  }
}

export function acquireGardenLearnLock(
  gardenDir: string,
  owner: LockOwner,
  now: number = Date.now(),
): GardenLearnLockResult {
  return acquireGardenLearnLockInternal(gardenDir, owner, now, undefined);
}

/** Resume a fresh lock only when the caller possesses its secret lease token. */
export function resumeGardenLearnLock(
  gardenDir: string,
  owner: LockOwner,
  leaseId: string,
  now: number = Date.now(),
): GardenLearnLockResult {
  if (!leaseId)
    throw new TypeError("leaseId is required to resume a Learn lock");
  return acquireGardenLearnLockInternal(gardenDir, owner, now, leaseId);
}

function heartbeatFencedGardenLearnLock(
  gardenDir: string,
  jobId: string,
  expectedLeaseId: string | undefined,
  now: number,
):
  | { status: "renewed"; lock: GardenLearnLock }
  | { status: "lost" }
  | { status: "retry" } {
  const currentState = readGardenLearnLockState(gardenDir);
  const current = currentState.status === "found" ? currentState.lock : null;
  const owner: LockOwner = current
    ? { gardenSlug: current.gardenSlug, jobId, buildId: current.buildId }
    : { gardenSlug: "unknown", jobId, buildId: "unknown" };
  const guard = acquireMutationGuard(gardenDir, owner);
  if (!guard) return { status: "retry" };
  try {
    const existingState = readGardenLearnLockState(gardenDir);
    if (existingState.status === "uncertain") return { status: "retry" };
    if (existingState.status === "missing") return { status: "lost" };
    const existing = existingState.lock;
    if (existing.jobId !== jobId) return { status: "lost" };
    if (expectedLeaseId !== undefined && existing.leaseId !== expectedLeaseId) {
      return { status: "lost" };
    }
    const renewed = { ...existing, heartbeatAt: new Date(now).toISOString() };
    if (!ownsMutationGuard(gardenDir, guard.token)) return { status: "retry" };
    writeGardenLearnLock(gardenDir, renewed, guard.token);
    return { status: "renewed", lock: renewed };
  } finally {
    releaseMutationGuard(gardenDir, guard.token);
  }
}

export function heartbeatGardenLearnLock(
  gardenDir: string,
  jobId: string,
  now: number = Date.now(),
): boolean {
  return (
    heartbeatFencedGardenLearnLock(gardenDir, jobId, undefined, now).status ===
    "renewed"
  );
}

function releaseFencedGardenLearnLock(
  gardenDir: string,
  jobId: string,
  expectedLeaseId?: string,
): boolean {
  const current = readGardenLearnLock(gardenDir);
  const owner: LockOwner = current
    ? { gardenSlug: current.gardenSlug, jobId, buildId: current.buildId }
    : { gardenSlug: "unknown", jobId, buildId: "unknown" };
  const guard = acquireMutationGuard(gardenDir, owner);
  if (!guard) return false;
  try {
    const existing = readGardenLearnLock(gardenDir);
    if (!existing || existing.jobId !== jobId) return false;
    if (expectedLeaseId !== undefined && existing.leaseId !== expectedLeaseId)
      return false;
    if (!ownsMutationGuard(gardenDir, guard.token)) return false;
    try {
      fs.rmSync(legacyLockPath(gardenDir), { recursive: true, force: true });
    } catch {
      // Do not hide a legacy ownership record unless both representations can
      // be released together. A later retry or stale recovery remains safe.
      return false;
    }
    if (!ownsMutationGuard(gardenDir, guard.token)) return false;
    fs.rmSync(lockPath(gardenDir), { force: true });
    return true;
  } finally {
    releaseMutationGuard(gardenDir, guard.token);
  }
}

export function releaseGardenLearnLock(gardenDir: string, jobId: string): void {
  // Compatibility API. Long-running callers should prefer the fenced lease.
  releaseFencedGardenLearnLock(gardenDir, jobId);
}

/** Acquire a fenced, automatically renewed lease for a long Learn operation. */
export function acquireGardenLearnLease(
  gardenDir: string,
  owner: LockOwner,
  options: GardenLearnLeaseOptions = {},
): GardenLearnLeaseResult {
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? DEFAULT_LOCK_HEARTBEAT_INTERVAL_MS;
  if (
    !Number.isFinite(heartbeatIntervalMs) ||
    heartbeatIntervalMs <= 0 ||
    heartbeatIntervalMs >= LOCK_STALE_MS
  ) {
    throw new RangeError(
      `heartbeatIntervalMs must be greater than 0 and less than ${LOCK_STALE_MS}`,
    );
  }
  const now = options.now ?? Date.now;
  const acquiredAt = now();
  if (
    options.processBoundStaleMs !== undefined &&
    (!Number.isFinite(options.processBoundStaleMs) ||
      options.processBoundStaleMs <= LOCK_STALE_MS ||
      options.processBoundStaleMs > MAX_PROCESS_BOUND_STALE_MS)
  ) {
    throw new RangeError(
      `processBoundStaleMs must be greater than ${LOCK_STALE_MS} and at most ${MAX_PROCESS_BOUND_STALE_MS}`,
    );
  }
  const processBoundOwner =
    options.processBoundStaleMs === undefined
      ? undefined
      : {
          processId: process.pid,
          hostname: os.hostname(),
          expiresAt: new Date(
            acquiredAt + options.processBoundStaleMs,
          ).toISOString(),
        };
  const acquired = acquireGardenLearnLockInternal(
    gardenDir,
    owner,
    acquiredAt,
    options.resumeLeaseId,
    processBoundOwner,
    // A process-bound owner represents a journaled mutation. Even after that
    // process dies or its absolute lease expires, admitting an ordinary Learn
    // or visualization writer before journal recovery could let a later
    // rollback clobber the new write. Recovery callers must opt in explicitly.
    options.refuseStaleProcessBoundTakeover ?? true,
    options.ingestionRecovery,
    options.scope,
    options.recoverStaleIngestionContent === true,
  );
  if ("conflict" in acquired)
    return { acquired: false, conflict: acquired.conflict };

  let lock = acquired.lock;
  let lost = false;
  let released = false;
  let lossReported = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopTimer = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const reportLoss = () => {
    if (lossReported) return;
    lossReported = true;
    try {
      options.onLeaseLost?.(readGardenLearnLock(gardenDir));
    } catch {
      /* observer only */
    }
  };
  const confirmOwnership = (): GardenLearnLeaseOwnership => {
    if (released || lost) return "lost";
    const observedNow = now();
    const processBoundExpiry = Date.parse(lock.processBoundExpiresAt ?? "");
    if (
      Number.isFinite(processBoundExpiry) &&
      observedNow >= processBoundExpiry
    ) {
      lost = true;
      stopTimer();
      reportLoss();
      return "lost";
    }
    let result: ReturnType<typeof heartbeatFencedGardenLearnLock>;
    try {
      result = heartbeatFencedGardenLearnLock(
        gardenDir,
        lock.jobId,
        lock.leaseId,
        observedNow,
      );
    } catch {
      // A transient filesystem failure must not crash the process or surrender
      // ownership. The next interval (and phase-boundary heartbeat) can retry.
      return "uncertain";
    }
    if (result.status === "retry") return "uncertain";
    if (result.status === "lost") {
      lost = true;
      stopTimer();
      reportLoss();
      return "lost";
    }
    lock = result.lock;
    return "owned";
  };
  const heartbeat = (): boolean => confirmOwnership() === "owned";

  const lease: GardenLearnLease = {
    get lock() {
      return lock;
    },
    get lost() {
      return lost;
    },
    confirmOwnership,
    heartbeat,
    release(): boolean {
      if (released) return false;
      released = true;
      stopTimer();
      return releaseFencedGardenLearnLock(gardenDir, lock.jobId, lock.leaseId);
    },
    abandon(): void {
      released = true;
      stopTimer();
    },
  };

  timer = setInterval(heartbeat, heartbeatIntervalMs);
  timer.unref?.();
  return { acquired: true, lease };
}
