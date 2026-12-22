import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import { gardenDocumentHref } from "../chat-markdown-links.ts";
import { gardenReadEntries, type GardenReadEntry } from "./garden-reader.ts";
import type { GardenToolResult } from "./garden-tools.ts";

export interface GardenGrepJob {
  contentRoot: string;
  clusters: { slug: string; name: string }[];
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
}

const GREP_MAX_MATCHES = 60;
const GREP_MAX_PER_FILE = 6;

// The reader process already isolates long lines and expensive expressions.
// A promise per line and an open/close round trip per page made a broad
// query spend its deadline on I/O. Read small groups of independent pages,
// still consuming results in the exact order returned by gardenReadEntries.
const PAGE_BATCH = 32;
const BLOCK_BYTES = 64 * 1024;

// Cap memory for parallel reads. A page with a line longer than a block
// is retried on its own, so only one huge line is ever retained at once.
async function visitLines(file: string, block: Buffer, parallel: boolean, visit: (line: string) => void) {
  const fd = await fs.promises.open(file, "r");
  try {
    const decoder = new StringDecoder("utf8");
    const fragments: string[] = [];
    for (;;) {
      const { bytesRead } = await fd.read(block, 0, block.length, null);
      if (!bytesRead) break;
      const chunk = decoder.write(block.subarray(0, bytesRead));
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        const part = chunk.slice(start, end);
        let line = part;
        if (fragments.length) {
          fragments.push(part);
          line = fragments.join("");
          fragments.length = 0;
        }
        visit(line.endsWith("\r") ? line.slice(0, -1) : line);
        start = end + 1;
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
      if (parallel && fragments.length > 1) return false;
    }
    fragments.push(decoder.end());
    visit(fragments.join(""));
    return true;
  } finally { await fd.close(); }
}

type PageMatch = { line: number; under?: string; text: string };

async function scanPage(file: string, entry: GardenReadEntry, matcher: RegExp, limit: number,
  block: Buffer, parallel: boolean, parseHeader = true): Promise<{ title: string; count: number; matches: PageMatch[] } | undefined> {
  const matches: PageMatch[] = [];
  let title = entry.slug;
  let inHeader = false;
  let heading = "";
  let count = 0;
  let number = 0;
  const complete = await visitLines(file, block, parallel, line => {
    number++;
    if (number === 1 && parseHeader && line === "---") { inHeader = true; return; }
    if (inHeader) {
      if (line === "---") inHeader = false;
      else if (line.startsWith("title:")) {
        const found = /^title:\s*["']?(.*?)["']?\s*$/.exec(line);
        if (found) title = found[1].slice(0, 512);
      }
      return;
    }
    const isHeading = /^#{1,6}\s+(.*)$/.exec(line);
    if (isHeading) heading = isHeading[1].trim().slice(0, 512);
    const at = line.search(matcher);
    if (at < 0) return;
    count++;
    if (matches.length >= limit) return;
    const start = Math.max(0, at - 200);
    matches.push({ line: number, ...(heading && !isHeading ? { under: heading } : {}),
      text: `${start > 0 ? "…" : ""}${line.slice(start, at + 300).trim()}${at + 300 < line.length ? "…" : ""}` });
  });
  if (!complete) return;
  // An unmatched opening rule is ordinary Markdown. Reopen this file only
  // on that path so a malformed header cannot hide the entire note.
  if (inHeader) return scanPage(file, entry, matcher, limit, block, parallel, false);
  return { title, count, matches };
}

/**
 * Exact search over the note text, the way a coding agent runs `rg`: the model
 * picks the words, every line containing them comes back, nothing is ranked
 * away. garden_search ranks passages by similarity, which is right for "what
 * do I have on control loops" and wrong for "how do my notes define a
 * hyperplane": on 2026-11-17 it put three "... Definition ..." pages above
 * the Math 1 page that defines it.
 */
async function grepGardens({ contentRoot, clusters, pattern, regex, caseSensitive }: GardenGrepJob): Promise<GardenToolResult> {
  if (!pattern) return { ok: false, tool: "garden_grep", error: "Give a pattern: a word or phrase from the question." };
  let matcher: RegExp;
  try {
    const source = regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matcher = new RegExp(source, caseSensitive ? "u" : "iu");
  } catch (error) {
    return { ok: false, tool: "garden_grep", error: `Invalid regular expression: ${error instanceof Error ? error.message : pattern}` };
  }
  const matches: Array<Record<string, unknown>> = [];
  const moreInFiles: Array<{ gardenId: string; relPath: string; matches: number }> = [];
  let total = 0;
  const blocks = Array.from({ length: PAGE_BATCH }, () => Buffer.allocUnsafe(BLOCK_BYTES));
  for (const cluster of clusters) {
    let entries;
    try { entries = await gardenReadEntries(contentRoot, cluster.slug); } catch { continue; }
    const read = async (entry: GardenReadEntry, index: number, parallel = true) => {
      const file = path.join(contentRoot, cluster.slug, entry.relPath);
      const limit = Math.min(GREP_MAX_PER_FILE, GREP_MAX_MATCHES - matches.length);
      try {
        return await scanPage(file, entry, matcher, limit, blocks[index], parallel);
      } catch (error) {
        if (!(error as NodeJS.ErrnoException).code) throw error;
        return null;
      }
    };
    for (let i = 0; i < entries.length; i += PAGE_BATCH) {
      const group = entries.slice(i, i + PAGE_BATCH);
      const pages = await Promise.all(group.map((entry, index) => read(entry, index)));
      for (const [index, entry] of group.entries()) {
        const page = pages[index] === undefined ? await read(entry, index, false) : pages[index];
        if (!page) continue;
        total += page.count;
        for (const match of page.matches) {
          if (matches.length === GREP_MAX_MATCHES) break;
          matches.push({ gardenId: cluster.slug, gardenName: cluster.name, relPath: entry.relPath,
            title: page.title, href: gardenDocumentHref(cluster.slug, entry.relPath), ...match });
        }
        if (page.count > GREP_MAX_PER_FILE && moreInFiles.length < 20) {
          moreInFiles.push({ gardenId: cluster.slug, relPath: entry.relPath, matches: page.count });
        }
      }
    }
  }
  return {
    ok: true,
    tool: "garden_grep",
    data: {
      pattern, totalMatches: total, shown: matches.length, matches,
      ...(moreInFiles.length ? { moreInFiles } : {}),
      hint: total === 0
        ? "No line contains this. Try a shorter stem, a synonym, the plural, or regex true with alternatives (hyperplanes?|affine set)."
        : "Read the best match in context with garden_get_page or garden_get_source_excerpt using its gardenId and relPath, with the matched words as query. 'under' is the heading the line sits in; in a source, that is its page.",
    },
  };
}

process.on("disconnect", () => process.exit(0));
process.on("message", async (job: GardenGrepJob) => {
  try {
    const result = await grepGardens(job);
    if (process.connected) process.send!({ result });
  } catch (error) {
    if (process.connected) process.send!({ error: error instanceof Error ? error.message : "Garden text search failed." });
  }
});
