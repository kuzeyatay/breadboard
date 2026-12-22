import crypto from "node:crypto";
import { externalRuntimePath as path } from "./external-runtime-path.ts";
import {
  acquireGardenLearnLease,
  acquireGardenContentLease,
  type GardenLearnLease,
  type GardenLearnLock,
  type GardenLearnLeaseOptions,
} from "./learn-atomic-promotion.ts";
import { isGardenUserPath, areGardenUserWritePaths, isGardenDocumentWritePath } from "./garden-user-content.ts";
import { waitForGardenWrite } from "./garden-write-wait.ts";

/**
 * Large VLM + AnyDoc ingestions can legitimately spend many hours extracting
 * and organizing hundreds of concepts. Keep the process-bound fence for the
 * maximum supported window; process death still makes the lease recoverable
 * immediately, while the absolute bound continues to protect against PID
 * reuse and leaked live owners.
 */
export const INGESTION_GARDEN_MUTATION_PROCESS_BOUND_MS = 24 * 60 * 60 * 1000;

export type GardenMutationLease = GardenLearnLease;

export interface GardenMutationLeaseOptions
  extends Pick<
    GardenLearnLeaseOptions,
    "heartbeatIntervalMs" | "now" | "processBoundStaleMs" | "ingestionRecovery"
  > {
  ownerId?: string;
  /** Exact write destinations; reads (such as the source of a copy) are excluded. */
  paths?: readonly string[];
  /** One existing Markdown file. The writer reserves the shared index before committing. */
  singleDocument?: boolean;
  /** Only crash-journal recovery may replace a dead process-bound owner. */
  recoverStaleProcessBoundLease?: boolean;
}

export class GardenMutationBusyError extends Error {
  readonly code = "GARDEN_MUTATION_BUSY";
  readonly status = 409;
  readonly conflict: GardenLearnLock;

  constructor(conflict: GardenLearnLock) {
    super("Garden is busy with another write. Try again shortly.");
    this.name = "GardenMutationBusyError";
    this.conflict = conflict;
  }
}

/** Recheck paths resolved by basename APIs after admission, under the save lease. */
export function assertGardenMutationWritePaths(lease: GardenMutationLease, gardenDir: string, paths: readonly string[]): void {
  if (lease.lock.documentPath) {
    if (paths.length !== 1 || paths[0].replace(/\\/g, "/").normalize("NFC").toLowerCase() !== lease.lock.documentPath ||
        !isGardenDocumentWritePath(gardenDir, paths[0])) {
      throw new Error("This save may change only the requested page.");
    }
    return;
  }
  if (lease.lock.buildId === "garden-save" && !areGardenUserWritePaths(gardenDir, paths)) {
    throw new Error("This save may change only independent user folders.");
  }
}

function boundedOwnerField(value: string, fallback: string): string {
  const normalized = value
    .trim()
    .replace(/[\r\n\0]/g, " ")
    .slice(0, 256);
  return normalized || fallback;
}

/**
 * Acquire the canonical sibling lease used by Learn publication and every
 * ordinary Garden writer. Reads intentionally do not take this lease.
 */
export function acquireGardenMutationLease(
  gardenDir: string,
  operation: string,
  options: GardenMutationLeaseOptions = {},
): GardenMutationLease {
  const resolvedGarden = path.resolve(gardenDir);
  if (options.singleDocument || (options.paths?.length && options.paths.every(isGardenUserPath))) {
    const content = acquireGardenContentLease(resolvedGarden, {
      paths: options.paths, singleDocument: options.singleDocument,
    });
    if (!content.acquired) throw new GardenMutationBusyError(content.conflict);
    return content.lease;
  }
  const ownerId = boundedOwnerField(
    options.ownerId ?? crypto.randomUUID(),
    crypto.randomUUID(),
  );
  const acquired = acquireGardenLearnLease(
    resolvedGarden,
    {
      gardenSlug: path.basename(resolvedGarden),
      jobId: `mutation:${boundedOwnerField(operation, "garden-write")}:${ownerId}`,
      buildId: `mutation-${crypto.randomUUID()}`,
    },
    {
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      now: options.now,
      processBoundStaleMs: options.processBoundStaleMs,
      ingestionRecovery: options.ingestionRecovery,
      refuseStaleProcessBoundTakeover:
        options.recoverStaleProcessBoundLease !== true,
      recoverStaleIngestionContent: options.recoverStaleProcessBoundLease === true,
    },
  );
  if (!acquired.acquired) {
    // Uploads do not wait for a Learn build: they write beside it and Learn's
    // publication carries their files into the garden it swaps in.
    if (
      /^document-ingestion(?:-recovery|-commit-recovery)?$/.test(operation) &&
      acquired.conflict.scope === "learn-output" &&
      options.processBoundStaleMs !== undefined
    ) {
      const beside = acquireGardenContentLease(resolvedGarden, {
        ingestion: {
          jobId: `mutation:${operation}:${ownerId}`,
          processBoundStaleMs: options.processBoundStaleMs,
          ingestionRecovery: options.ingestionRecovery,
          recoverStale: options.recoverStaleProcessBoundLease === true,
        },
      });
      if (beside.acquired) return beside.lease;
      throw new GardenMutationBusyError(beside.conflict);
    }
    throw new GardenMutationBusyError(acquired.conflict);
  }
  return acquired.lease;
}

export async function withGardenMutationLease<T>(
  gardenDir: string,
  operation: string,
  action: (lease: GardenMutationLease) => Promise<T> | T,
  options: GardenMutationLeaseOptions = {},
): Promise<T> {
  const lease = await waitForGardenWrite(() => acquireGardenMutationLease(gardenDir, operation, options));
  try {
    return await action(lease);
  } finally {
    lease.release();
  }
}

export function isGardenMutationBusyError(
  error: unknown,
): error is GardenMutationBusyError {
  return (
    error instanceof GardenMutationBusyError ||
    (error instanceof Error &&
      "code" in error &&
      error.code === "GARDEN_MUTATION_BUSY")
  );
}
