import * as path from "node:path";
import { newerDataRootVersion, recordDataRootVersion } from "./data-root-version";
import { ensureMutableDirectories, resolvePaths, type PathResolverInput, type ResolvedPaths } from "./path-resolver";
import { loadOrCreatePersistentConfig, type PersistentDesktopConfig } from "./runtime-config";

type StartupStorage =
  | { kind: "ready"; paths: ResolvedPaths; config: PersistentDesktopConfig }
  | { kind: "newer"; dataRoot: string; version: string };

interface StorageFailure {
  title: string;
  message: string;
  detail: string;
}

export async function openStartupStorage(
  input: PathResolverInput,
  appVersion: string,
  askRetry: (failure: StorageFailure) => Promise<boolean>,
): Promise<StartupStorage | null> {
  for (;;) {
    let location = input.userDataDir;
    let settings = false;
    try {
      // Re-read relocation preferences and migration locks on every attempt.
      const paths = resolvePaths(input);
      location = paths.dataRoot;
      const newer = newerDataRootVersion(paths.dataRoot, appVersion);
      if (newer) return { kind: "newer", dataRoot: paths.dataRoot, version: newer };
      ensureMutableDirectories(paths);
      settings = true;
      location = path.join(paths.configDir, "desktop-config.json");
      const config = loadOrCreatePersistentConfig(paths.configDir);
      settings = false;
      location = paths.dataRoot;
      recordDataRootVersion(paths.dataRoot, appVersion);
      return { kind: "ready", paths, config };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "The operation failed.";
      const action = settings
        ? "Check the settings file and its folder permissions, then choose Retry."
        : "Once the storage is available and writable, choose Retry.";
      const retry = await askRetry({
        title: settings ? "Breadboard settings" : "Breadboard storage",
        message: settings ? "Breadboard could not open its settings." : "Breadboard could not open its data folder.",
        detail: [reason, action, location].join("\n\n"),
      });
      if (!retry) return null;
    }
  }
}
