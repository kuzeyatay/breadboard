import { Worker } from "node:worker_threads";
import fs from "node:fs";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { dashboardDataDir, repositoryRoot, runtimeV2PayloadRoot } from "../runtime-paths.ts";
import { managedPayloadReady } from "../../../scripts/runtime-v2-bulk-paths.mjs";

export const ARCHIVE_PAYLOAD = "runtime-v2/toolchains/swarmholler";
export const ARCHIVE_DOWNLOAD = "About 6 GB of book metadata over HTTPS. Allow 6 GiB free during setup. No book files or public sharing.";
const PRIMARY = "swarmholler.db";
const SECONDARY = "zlib3.db";

export interface BookCatalog {
  directory: string;
  linked: boolean;
  installed: boolean;
  secondary: boolean;
  problem?: string;
}

function hasFile(directory: string, file: string) {
  return fs.lstatSync(path.join(directory, file), { throwIfNoEntry: false })?.isFile() === true;
}

// The only override comes from the user's local settings. A disconnected
// external drive must never trigger a second install on a different drive.
export function bookCatalog(): BookCatalog {
  const config = path.join(dashboardDataDir(), "config", "swarmholler.json");
  let linked = true;
  try {
    if (fs.lstatSync(config, { throwIfNoEntry: false })) {
      const raw = fs.readFileSync(config, "utf8");
      const directory = JSON.parse(raw.replace(/^\uFEFF/u, ""))?.directory;
      if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new Error("Invalid link");
      return { directory, linked, installed: hasFile(directory, PRIMARY), secondary: hasFile(directory, SECONDARY) };
    }
    linked = false;
    const directory = runtimeV2PayloadRoot(ARCHIVE_PAYLOAD);
    return { directory, linked, installed: managedPayloadReady(directory, ARCHIVE_PAYLOAD), secondary: true };
  } catch {
    return {
      directory: "", linked, installed: false, secondary: false,
      problem: linked ? "Check the catalog link in config/swarmholler.json."
        : "Reconnect the large-file drive and check Breadboard’s storage settings.",
    };
  }
}

export function parseBookQuery(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const args = value as Record<string, unknown>;
  if (Object.keys(args).some(key => !["query", "count"].includes(key))) return null;
  const count = args.count === undefined ? 6 : args.count;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 12) return null;
  if (typeof args.query !== "string" || args.query.length > 200) return null;
  // Both Swarmholler indexes use detail=column, so match individual literal
  // tokens. No caller-supplied SQL, FTS operators, wildcards or file paths.
  const tokens = args.query.normalize("NFC").match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length > 16) return null;
  return { match: tokens.map(word => '"' + word + '"').join(" AND "), count };
}

type BookQuery = NonNullable<ReturnType<typeof parseBookQuery>>;
interface SearchResult {
  scope: string;
  books: Array<{
    title: string; author: string; year: string | null; language: string | null;
    format: string | null; source: string; url?: string;
  }>;
}

export function searchBooks(catalog: BookCatalog, query: BookQuery): Promise<SearchResult> {
  const script = path.join(repositoryRoot(), "dashboard", "scripts", "swarmholler-query.mjs");
  return new Promise((resolve, reject) => {
    const worker = new Worker(script, { workerData: { catalog, query }, execArgv: [] });
    const timer = setTimeout(() => {
      reject(new Error("Catalog search timed out"));
      void worker.terminate();
    }, 30_000);
    let received = false;
    worker.once("error", reject);
    worker.once("message", (result) => {
      received = true;
      resolve(result);
    });
    worker.once("exit", () => {
      clearTimeout(timer);
      if (!received) reject(new Error("Catalog search ended without a result"));
    });
  });
}
