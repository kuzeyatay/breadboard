import { createHash } from "node:crypto";
import { externalRuntimeFilesystem as fs } from "./external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "./external-runtime-path.ts";

/** Preserve the exact pre-edit Markdown under the Garden write lease. */
export function backupBeforeEdit(gardenDir: string, filePath: string, content: string): void {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const relativePath = path.relative(gardenDir, filePath).replace(/\\/g, "/");
  const directory = path.join(gardenDir, ".breadboard", "markdown-edit-history", hash(relativePath));
  fs.mkdirSync(directory, { recursive: true });
  const backup = path.join(directory, `${hash(content)}.md`);
  if (fs.existsSync(backup)) {
    if (fs.readFileSync(backup, "utf8") !== content) throw new Error("The note backup could not be verified. The note was not changed.");
    return;
  }
  fs.writeFileSync(backup, content, { encoding: "utf8", flag: "wx" });
}
