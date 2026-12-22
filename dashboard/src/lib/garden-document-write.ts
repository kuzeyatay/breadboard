import { randomUUID } from "node:crypto";
import { externalRuntimeFilesystem as fs } from "./external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "./external-runtime-path.ts";
import { assertGardenMutationWritePaths, GardenMutationBusyError, type GardenMutationLease } from "./garden-mutation-lease-core.ts";
import { waitForGardenWrite } from "./garden-write-wait.ts";
import { withTransientFileOpenRetry } from "./resilient-fs.ts";

/** Stage independent page writes concurrently. Only the atomic replacement and
 * the caller's navigation refresh need the shared index reservation. */
export async function replaceGardenDocument(
  gardenDir: string,
  filePath: string,
  content: string,
  lease: GardenMutationLease,
  signal: AbortSignal,
): Promise<void> {
  const temporary = path.join(path.dirname(filePath), `.garden-save-${randomUUID()}.tmp`);
  const { mode } = await fs.promises.stat(filePath);
  try {
    await fs.promises.writeFile(temporary, content, { flag: "wx", mode, signal });
    await waitForGardenWrite(() => {
      if (lease.tryReserveIndex?.()) return;
      if (lease.lost || !lease.tryReserveIndex) throw new Error("The document write lease was lost.");
      throw new GardenMutationBusyError(lease.lock);
    }, signal);
    signal.throwIfAborted();
    assertGardenMutationWritePaths(lease, gardenDir, [path.relative(gardenDir, filePath)]);
    withTransientFileOpenRetry(() => fs.renameSync(temporary, filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
    }
    throw error;
  }
}
