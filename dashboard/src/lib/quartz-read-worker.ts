import { existingGardenFolder, GardenFilesystemError } from "./garden-directory.ts";
import { walkClusterMarkdown } from "./cluster-markdown-files.ts";
import { renderQuartzDocument, renderQuartzFolder } from "./generated/quartz-reader.mjs";
import { externalRuntimeFilesystem as fs } from "./external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "./external-runtime-path.ts";

type DocumentInput = Omit<Parameters<typeof renderQuartzDocument>[0], "allFiles">;
type Fragment = { id: unknown; source: string };
export interface QuartzRequests {
  document: DocumentInput;
  fragments: Omit<DocumentInput, "content"> & { fragments: Fragment[] };
  folder: { clusterDir: string; clusterSlug: string; contentRoot: string; folder: string; title: string; folders: { folder: string; name: string }[] };
}
export interface QuartzResults {
  document: Awaited<ReturnType<typeof renderQuartzDocument>>;
  fragments: Array<{ id: unknown; html: string }>;
  folder: Awaited<ReturnType<typeof renderQuartzFolder>>;
}
export type QuartzJob = { [K in keyof QuartzRequests]: { type: K; input: QuartzRequests[K] } }[keyof QuartzRequests];

async function render(job: QuartzJob) {
  if (job.type === "folder") {
    const { clusterDir, clusterSlug, contentRoot, folder, title, folders } = job.input;
    const folderNames = new Map(folders.map(item => [item.folder, item.name]));
    const files: Array<{ relativePath: string; content: string }> = [];
    async function walk(relative: string) {
      const entries = await fs.promises.readdir(path.join(clusterDir, relative), { withFileTypes: true });
      if (!entries.some(entry => entry.isFile() && /^_?index\.md$/i.test(entry.name))) {
        const name = folderNames.get(relative) ?? relative.split("/").at(-1)!;
        files.push({ relativePath: `${clusterSlug}/${relative}/_index.md`, content: `---\ntitle: ${JSON.stringify(name)}\n---\n` });
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || entry.name.startsWith(".") || entry.name === "assets") continue;
        const rel = `${relative}/${entry.name}`;
        if (entry.isDirectory()) await walk(rel);
        else if (entry.isFile() && entry.name.endsWith(".md")) {
          files.push({ relativePath: `${clusterSlug}/${rel}`, content: await fs.promises.readFile(path.join(clusterDir, rel), "utf8") });
        }
      }
    }
    await walk(existingGardenFolder(clusterDir, folder));
    return renderQuartzFolder({ relativePath: `${clusterSlug}/${folder}`, contentRoot, title, files });
  }
  const allFiles = walkClusterMarkdown(job.input.contentRoot).map(page => page.relPath);
  if (job.type === "document") return renderQuartzDocument({ ...job.input, allFiles });
  const { relativePath, contentRoot, fragments } = job.input;
  const results: QuartzResults["fragments"] = [];
  for (const { id, source } of fragments) {
    const { html } = await renderQuartzDocument({ relativePath, contentRoot, allFiles, content: source });
    results.push({ id, html });
  }
  return results;
}

process.on("disconnect", () => process.exit(0));
process.on("message", async (job: QuartzJob) => {
  try {
    const result = await render(job);
    if (process.connected) process.send!({ result });
  } catch (error) {
    if (process.connected) process.send!({ error: error instanceof Error ? error.message : "Quartz rendering failed.",
      status: error instanceof GardenFilesystemError ? error.status : undefined });
  }
});
