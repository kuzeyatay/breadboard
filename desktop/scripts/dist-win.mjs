// Runs electron-builder with the release output on a plain local disk.
//
// The repository may live inside a OneDrive-synced folder; OneDrive holds
// locks on freshly written files while uploading, which breaks
// electron-builder's clean/copy cycle. Output therefore defaults to
// %LOCALAPPDATA%/breadboard-desktop-build/release (override with
// BREADBOARD_DESKTOP_RELEASE_DIR).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function releaseDir() {
  const configured = process.env.BREADBOARD_DESKTOP_RELEASE_DIR?.trim();
  if (configured) return path.resolve(configured);
  const base =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local")
      : path.join(os.homedir(), ".cache");
  return path.join(base, "breadboard-desktop-build", "release");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const output = releaseDir();
  console.log(`[dist-win] building installer into ${output}`);
  const builder = createRequire(import.meta.url).resolve("electron-builder/cli.js");
  const result = spawnSync(
    process.execPath,
    [builder, "--win", "--x64", `--config.directories.output=${output}`, ...process.argv.slice(2)],
    {
      cwd: desktopRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        // Level 5 uses a 16 MiB dictionary in the bundled 7-Zip. Avoid
        // builder's -mx=9 default while compressing the full offline download.
        ELECTRON_BUILDER_COMPRESSION_LEVEL:
          process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL?.trim() || "5",
      },
    },
  );
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
