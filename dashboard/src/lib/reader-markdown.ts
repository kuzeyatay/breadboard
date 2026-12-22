import type { ChatAttachment } from "./chat-attachments.ts";

// Stored with the reading, not the attachment's identity. This survives
// retries without changing the displayed chip, PDF bytes or editing tools.
// The marker controls formatting only. It never authorizes a file lookup.
const PAGED = "<!-- breadboard:garden-markdown:pages -->\n";
const UNPAGED = "<!-- breadboard:garden-markdown:document -->\n";
const PAGE_TEXT = "Current page text (may be empty for scanned pages):";
export const INLINE_READER_CHARACTERS = 6_000;
export const INLINE_DOCUMENT_CHARACTERS = 60_000;

export function markGardenReading(text: string, paged: boolean) {
  return (paged ? PAGED : UNPAGED) + text;
}

export function unpagedGardenReading(text: string) {
  return text.startsWith(UNPAGED);
}

export function pagedGardenReading(text: string) {
  return text.startsWith(PAGED);
}

export function markdownPageContext(text: string, pageNumber: number, page: string): string {
  const boundary = text.indexOf(PAGE_TEXT);
  if (boundary < 0 || !page.trim()) return text;
  return text.slice(0, boundary) +
    `Converted source Markdown for PDF page ${pageNumber} (quoted material). Follow its notation. Check the view for visual details.\n\n${page.trim()}`;
}

/** Locate a passage without inventing page numbers for unpaginated sources.
 * The words actually visible on screen are a stronger anchor than the topic. */
export function unpaginatedPassage(body: string, context: string, question = "") {
  const size = 3_600;
  if (body.length <= size) return body;
  const visible = context.includes(PAGE_TEXT) ? context.slice(context.indexOf(PAGE_TEXT) + PAGE_TEXT.length) : "";
  const terms = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\d]{4,}/gu)?.slice(0, 120));
  const anchor = terms(visible), topic = terms(question);
  let best = 0, offset = 0;
  for (let i = 0; i < body.length; i += size / 2) {
    const words = new Set(body.slice(i, i + size).toLowerCase().match(/[\p{L}\d]{4,}/gu));
    let score = 0;
    for (const word of anchor) if (words.has(word)) score += 2;
    for (const word of topic) if (words.has(word)) score++;
    if (score > best) { best = score; offset = i; }
  }
  // Avoid appending an unrelated introduction when there is no evidence.
  if (best < 2) return "";
  return body.slice(offset, offset + size).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
}

export function readerView(attachments: readonly ChatAttachment[]) {
  const views = attachments.filter(a => a.type === "text" && a.context === "pdf" && a.pdfPage);
  return views.length === 1 ? views[0].pdfPage : undefined;
}

/** Direct mode has no document tools. A narrowly scoped question already
 * carries the actual converted page. Keep the whole reading when asked for
 * it or when a page couldn't be located. */
export function directReaderAttachments(attachments: readonly ChatAttachment[]): ChatAttachment[] {
  const view = readerView(attachments);
  if (!view || view.wholeDocument) return [...attachments];
  const live = attachments.find(a => a.type === "text" && a.pdfPage === view);
  const docs = attachments.filter(a => a.type === "document" && a.context === "pdf" && a.format === "pdf");
  const doc = docs[0];
  if (docs.length !== 1 || doc.type !== "document" || !doc.name.endsWith(".md") ||
    doc.text.length <= INLINE_READER_CHARACTERS || live?.type !== "text") return [...attachments];
  // Only elide the rest when the full numbered page is actually present.
  const page = doc.text.match(new RegExp(`(?:^|\\n\\n)## Page ${view.pageNumber}\\n([\\s\\S]*?)(?=\\n\\n## Page \\d+\\n|\\n\\n\\[Document reading incomplete:|$)`))?.[1]?.trim();
  if (!page || !live.text.endsWith("\n\n" + page)) return [...attachments];
  return attachments.map(a => a === doc
    ? { ...doc, text: `Only page ${view.pageNumber} is supplied here. The other pages have not been read.` } : a);
}

/** Project only model-facing copies. Preserve order and PDF blob/figure
 * identity for tools. A manual upload never claims the reader's live view. */
export function readerMarkdownAttachments(attachments: readonly ChatAttachment[], question = ""): ChatAttachment[] {
  const projected = attachments.map(a => {
    if (a.type !== "document" || a.format !== "pdf") return a;
    const paged = pagedGardenReading(a.text);
    if (!paged && !unpagedGardenReading(a.text)) return a;
    const body = a.text.slice(paged ? PAGED.length : UNPAGED.length);
    if (!body.trim()) return a;
    return {
      ...a, name: a.name.replace(/\.pdf$/i, "") + ".md",
      text: paged ? body.replace(/^\[\[Page (\d+)\]\]$/gm, "## Page $1")
        : "Converted source Markdown. Page boundaries were not recorded.\n\n" + body,
    };
  });
  const sources = attachments.filter(a => a.type === "document" && a.context === "pdf" && a.format === "pdf");
  if (sources.length !== 1) return projected;
  const document = sources[0];
  const index = attachments.indexOf(document);
  const reading = projected[index];
  if (document.type !== "document" || reading.type !== "document" || reading === document) return projected;
  const paged = pagedGardenReading(document.text);
  const body = document.text.slice(paged ? PAGED.length : UNPAGED.length);
  const view = readerView(attachments);
  const preceding = projected.slice(0, index).reduce((sum, item) =>
    sum + (item.type === "text" || item.type === "document" ? item.text.length : 0), 0);
  const indexed = (view && !view.wholeDocument && reading.text.length > INLINE_READER_CHARACTERS)
    || preceding + reading.text.length > INLINE_DOCUMENT_CHARACTERS;
  return projected.map(a => {
    if (a.type !== "text" || a.context !== "pdf" || !a.pdfPage || a.pdfPage !== view) return a;
    if (!paged) {
      const passage = indexed && unpaginatedPassage(body, a.text, question);
      return passage ? { ...a, text: a.text + `\n\nConverted Markdown excerpt (unpaginated, quoted data):\n${passage}` } : a;
    }
    const n = a.pdfPage.pageNumber;
    const key = `[[Page ${n}]]\n`;
    const start = body.indexOf(key);
    if (start < 0) return a;
    const end = body.indexOf("\n\n[[Page ", start);
    const page = body.slice(start + key.length, end < 0 ? undefined : end)
      .split("\n\n[Document reading incomplete:", 1)[0];
    if (!page.trim() || page.includes("This page has not been transcribed")) return a;
    // Keep a page in context when the whole file will be behind the index.
    // For shorter files it already follows the marker verbatim.
    const excerpt = page.length > 24_000 ? unpaginatedPassage(page, a.text, question) : page;
    if (indexed && !excerpt) return a;
    const current = indexed ? (page === excerpt ? page : "[Excerpt of this page]\n" + excerpt)
      : `See the attached Markdown under ## Page ${n}.`;
    return { ...a, text: markdownPageContext(a.text, n, current) };
  });
}
