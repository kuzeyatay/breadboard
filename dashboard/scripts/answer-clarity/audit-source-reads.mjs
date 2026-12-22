// Count full-note and primary Markdown reads of local converted documents.
// No network, model calls, index writes, saved text, titles or paths in output.
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getEncoding } from "js-tiktoken";
import { convertedSourceExcerpt, gardenReadEntries, parseGardenReadNode } from "../../src/lib/hermes/garden-reader.ts";
import { convertedGardenDocument } from "../../src/lib/pdf-garden-reading.ts";

const { values } = parseArgs({options: { root:{type:"string"}, garden:{type:"string"}, prefix:{type:"string"} }});
if (!values.root || !values.garden || /[/\\:\0%]|^\./.test(values.garden)) {
  throw new Error("Provide --root <content path> --garden <slug> and optionally --prefix <filename prefix>.");
}
const enc = getEncoding("o200k_base");
const counts = {
  documents:0, noConversion:0, unpaged:0, pagesWithText:0, pagesWithoutText:0, reviewNotices:0,
  noteTokens:0, markdownTokens:0, indexTokens:0, noteReadsAt4000:0, noteReadsAt12000:0,
  markdownReadsAt12000:0, indexReadsAt12000:0,
};
for (const entry of await gardenReadEntries(values.root, values.garden)) {
  if (!entry.slug.startsWith(values.prefix ?? "")) continue;
  const raw = readFileSync(path.join(values.root, values.garden, entry.relPath), "utf8");
  if (!/^source_pdf: .+\.pdf/mi.test(raw)) continue;
  const node = parseGardenReadNode(entry, raw);
  const { pages, pageNumbers, review, unpaged } = convertedGardenDocument(node.content);
  if (!Object.keys(pages).length && !unpaged) { counts.noConversion++; continue; }
  counts.documents++;
  counts.unpaged += Number(!!unpaged);
  counts.reviewNotices += Number(!!review);
  counts.pagesWithText += Object.keys(pages).length;
  counts.pagesWithoutText += pageNumbers.length - Object.keys(pages).length;
  counts.noteTokens += enc.encode(node.content).length;
  counts.noteReadsAt4000 += Math.ceil(node.content.length / 4_000);
  counts.noteReadsAt12000 += Math.ceil(node.content.length / 12_000);
  for (const view of unpaged ? ["markdown"] : ["markdown", "page_index"]) {
    let offset = 0;
    for (;;) {
      const read = convertedSourceExcerpt(node, { view, offset });
      if (!read?.content || read.offset !== offset || !read.content.isWellFormed()) throw new Error("Missing or broken continuation.");
      const kind = view === "markdown" ? "markdown" : "index";
      counts[kind + "Tokens"] += enc.encode(read.content).length;
      counts[kind + "ReadsAt12000"]++;
      offset += read.content.length;
      if (!read.truncated) {
        if (offset !== read.totalChars) throw new Error("Missing tail.");
        break;
      }
      if (read.nextOffset !== offset) throw new Error("Offset mismatch.");
    }
  }
}
console.log(JSON.stringify(counts, null, 2));
