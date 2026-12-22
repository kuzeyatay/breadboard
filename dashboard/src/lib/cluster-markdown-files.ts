import type { Stats } from "node:fs";
import { externalRuntimeFilesystem as fs } from "./external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "./external-runtime-path.ts";

export interface ClusterMarkdownEntry {
  /** Basename, e.g. "note.md". */
  entry: string;
  /** Absolute path on disk. */
  filePath: string;
  /** POSIX path relative to the cluster directory, e.g. "caches/note.md". */
  relPath: string;
  /** POSIX directory relative to the cluster directory, "" for the cluster root. */
  folder: string;
  stat: Stats;
}

/**
 * Recursively enumerate the markdown notes of a cluster, descending into
 * sub-folders. Skips the `assets/` directory, dotfiles, and folder index files
 * (`_index.md` / `index.md`). Note identity stays the basename, so filenames are
 * expected to be unique within a cluster regardless of folder.
 */
export function walkClusterMarkdown(
  clusterDir: string,
  options: { rootOnly?: boolean } = {},
): ClusterMarkdownEntry[] {
  const steps = walkClusterMarkdownSteps(clusterDir, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The walk above, yielding between files so a cooperative scan stays responsive. */
export function* walkClusterMarkdownSteps(
  clusterDir: string,
  options: { rootOnly?: boolean; folders?: string[] } = {},
): Generator<void, ClusterMarkdownEntry[]> {
  if (!fs.existsSync(clusterDir)) return [];

  const results: ClusterMarkdownEntry[] = [];
  const walk = function* (dir: string, relDir: string): Generator<void> {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const dirent of entries) {
      yield;
      const name = dirent.name;
      if (dirent.isDirectory()) {
        if (options.rootOnly || name === "assets" || name.startsWith(".")) continue;
        const folder = relDir ? `${relDir}/${name}` : name;
        options.folders?.push(folder);
        yield* walk(path.join(dir, name), folder);
        continue;
      }
      if (!dirent.isFile() || !name.endsWith(".md")) continue;
      const lower = name.toLowerCase();
      if (lower === "_index.md" || lower === "index.md") continue;

      const filePath = path.join(dir, name);
      const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      results.push({
        entry: name,
        filePath,
        relPath: relDir ? `${relDir}/${name}` : name,
        folder: relDir,
        stat,
      });
    }
  };

  yield* walk(clusterDir, "");
  return results.sort((a, b) => a.relPath.localeCompare(b.relPath));
}
