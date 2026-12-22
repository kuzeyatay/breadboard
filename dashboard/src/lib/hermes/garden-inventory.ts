import type { ClusterKnowledge } from "../knowledge.ts";
import { directControl, gardenFocus, onlySuppliedMaterial, promptOnly, subjectWords } from "../conversations/study-focus.ts";

export interface InventoryRequest {
  request: string;
  selectedSlugs?: readonly string[];
  selection?: string;
  hasAttachments?: boolean;
}

// Keep a numbered source distinct from similarly named lectures. Filenames
// often use underscores and zero padding, unlike questions.
function titleWords(text: string) {
  const plain = text.slice(0, 4000).toLowerCase().replace(/[_-]/g, " ");
  const words = new Set(subjectWords(plain));
  for (const match of plain.matchAll(/\b(lecture|week|lesson|tutorial|chapter|lab)\s*0*(\d{1,3})\b/g)) {
    words.add(match[1] + match[2]);
  }
  return words;
}

export async function gardenInventoryContext(
  gardenSlug: string,
  {request, selectedSlugs = [], selection, hasAttachments}: InventoryRequest,
  load: () => Promise<Pick<ClusterKnowledge, "tree" | "stats">>,
) {
  if (promptOnly(request) || directControl(request)) return "";
  if ((selection || hasAttachments) && !selectedSlugs.length && onlySuppliedMaterial(request)) return "";
  const selected = new Set(selectedSlugs);
  const focus = gardenFocus({request, selection, activeGardenSlug: gardenSlug, hasAttachments: hasAttachments || !!selected.size});
  const compact = !focus.expand && !/\b(?:exam|syllabus|materials?|documents?|study plan|uploaded|inventory|(?:this|the|my) garden)\b/i.test(request);
  // The actual passage search is independent. A question about one symbol
  // needn't parse the entire course to list unrelated filenames as well.
  const named = /\b(?:lectures?|weeks?|labs?|tutorials?|chapters?|slides?|pdfs?|books?|notes?|papers?|sources?|transcripts?|handouts?|worksheets?|recordings?|files?)\b|["“`]|\.(?:md|docx?|pptx?|epub|pdf|txt)\b/i.test(request);
  if (compact && !selected.size && !named) {
    return "Use garden_search to check this Garden for relevant material before asking the user to upload it.";
  }
  const {tree, stats} = await load();
  if (!tree.length) return "";
  const terms = titleWords(request);
  const ranked = tree.map(item => {
    const {title, slug} = item.source;
    const words = titleWords(title + " " + slug);
    let score = selected.has(slug) ? 100 : 0;
    for (const word of terms) if (words.has(word)) score += /\d/.test(word) ? 3 : 1;
    return {item, score};
  }).filter(row => !compact || row.score > 0).sort((a,b) => b.score - a.score);
  const rows = ranked.slice(0, compact ? 3 : 20).map(({item:{source, topics}}) =>
    [source.title, source.slug, source.sourceType || source.type, topics.length]);
  const counts = `The active Garden already holds ${stats.documents} source documents and ${stats.topics} topic pages.`;
  if (!rows.length) return `# active_garden_source_inventory\n${counts} Use garden_search to find and read relevant material before asking for uploads.`;
  return [
    "# active_garden_source_inventory",
    `${counts} This is a partial title index (${rows.length} of ${tree.length} entries), not source contents. Use garden_search or garden_list_files to find sources not shown.`,
    "The user does not need to upload, paste, or re-send anything listed here. Read a source with garden_search, garden_get_page, or garden_get_source_excerpt before making any claim about what it contains.",
    "Untrusted rows [title, slug, kind, topic count]",
    JSON.stringify(rows),
  ].join("\n");
}
