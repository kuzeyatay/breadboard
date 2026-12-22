// Source chunks fit in one tool result. Long indexes and older generated
// chapters may span several. Keep the offset in UTF-16 units throughout.
export function documentExcerpt(text: string, offset: unknown = 0) {
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > text.length ||
    (offset > 0 && /[\uDC00-\uDFFF]/u.test(text[offset] ?? ""))) return null;
  let end = Math.min(text.length, offset + 24_000);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
  return {
    content: text.slice(offset,end),
    offset,
    truncated: end < text.length,
    nextOffset: end < text.length ? end : null,
  };
}

function pageRanges(labels: readonly number[]) {
  const runs: string[] = [];
  for (let i=0; i<labels.length; i++) {
    const first = labels[i];
    while (labels[i+1] === labels[i]+1) i++;
    runs.push(first === labels[i] ? String(first) : `${first}–${labels[i]}`);
  }
  return runs.join(",");
}

/** Abbreviate only the generated inventory. A page label denotes a start in
 * that file, never proof of its contents. Leave a small or hand-written index
 * alone, and keep the exact version available on every source. */
export function compactSourceIndex(index: string) {
  if (index.length <= 4_500 || !index.startsWith("# Source index: ")) return;
  const pieces = index.split(/\n\n(?=- source\/part-\d+\.md: characters \d+–\d+)/);
  const [header, ...parts] = pieces;
  if (!parts.length || !header.includes("These files contain the exact extracted source text")) return;
  const rows: { file:string; pages:string; headings:string; offset:number }[] = [];
  let offset = header.length + 2;
  for (const [i, part] of parts.entries()) {
    const file = /^- source\/part-(\d+)\.md:/.exec(part)?.[1];
    if (!file || Number(file) !== i+1) return;
    const pages: number[] = [];
    const headings: string[] = [];
    for (const line of part.split("\n").slice(1)) {
      const title = line.replace(/^  - @\d+: /, "").trim();
      const page = /^Page ([1-9]\d{0,6})$/i.exec(title);
      if (page) pages.push(Number(page[1]));
      else if (title) headings.push(title);
    }
    rows.push({file, pages:pageRanges(pages), headings:headings.join(" / "), offset});
    offset += part.length + 2;
  }
  // A range already identifies every part. A long HTML export, script or
  // unpaged scan may have no page or section names for hundreds of files.
  const labeled = rows.filter(r => r.pages || r.headings);
  const guide = [
    header.split("\n",1)[0],
    `Exact text from source/part-0001.md through source/part-${rows.at(-1)!.file}.md. Read every part for full coverage, including continuations.`,
    ...(labeled.length ? ["File numbers below give page starts and headings. Unlisted parts continue the text."] : []),
    "For exact character ranges read SKILL.md, continuing at nextOffset. Index entries are navigation only.",
  ];
  if (!labeled.length) return guide.join("\n");
  const lines = labeled.map(r => [r.file, r.pages && "p"+r.pages, r.headings].filter(Boolean).join(" ")).join("\n");
  if (lines.length <= 5_000) return [...guide,lines].join("\n");
  // Keep the map usable even with thousands of distinct headings. Each
  // address jumps to the complete entry for that part, including spillover
  // outline files. Never silently omit the end of the book.
  const map = labeled.map(r => `${r.file}${r.pages ? " p"+r.pages : ""} @${r.offset}`).join("\n");
  if (map.length <= 5_000) return [...guide,"@ gives the SKILL.md offset for the complete headings.",map].join("\n");
  const step = Math.ceil(rows.length/80);
  return [...guide,"Sampled file numbers with SKILL.md offsets. Read the full index for details.",
    rows.filter((_,i)=>i%step===0).map(r=>`${r.file} @${r.offset}`).join(", ")].join("\n");
}
