import { createHash } from "node:crypto";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Root, RootContent } from "mdast";
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";

export interface SourceImageReference {
  imagePath: string;
  caption: string;
  context: string;
  pageNumber?: number;
  timestamp?: string;
}

interface Section {
  heading: string;
  start: number;
  end: number;
  text: string;
  pageNumber?: number;
  timestamp?: string;
}

function words(node: Root | RootContent): string {
  if (node.type === "code" || node.type === "image" || node.type === "imageReference" || node.type === "html") return "";
  if ("value" in node) return node.value;
  return "children" in node ? node.children.map(words).join(" ") : "";
}

export function compactVisualText(value: string, limit = 2400): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

export function genericVisualCaption(caption: string): boolean {
  return !caption.trim() || /^(?:(?:source|embedded)?\s*(?:image|figure|diagram|graph|table)(?:\s*\d+)?|fig\.?\s*\d+|page \d+(?: (?:figure \d+|snapshot))?|frame at .*)$/i.test(caption.trim());
}

function isTrackingPixel(imagePath: string): boolean {
  if (!imagePath.toLowerCase().includes("pixel.wp.com")) return false;
  try {
    const url = new URL(imagePath);
    return url.hostname === "pixel.wp.com" && url.pathname === "/g.gif";
  } catch { return false; }
}

interface ParsedImageReferences {
  images: SourceImageReference[];
  contexts: Map<number, string>;
  size: number;
}

// Parsing a large OCR source book takes seconds, and every figure search used
// to parse every candidate page again. The result depends only on the page
// text and its source_images, so keep recent results by their digest. Only
// compact contexts are kept, never the page text, and the total is bounded.
const parsedReferences = new Map<string, ParsedImageReferences>();
const PARSED_REFERENCES_LIMIT = 32 * 1024 * 1024;
let parsedReferencesSize = 0;

/** A cached slice of a parsed page would otherwise keep that whole page alive in V8. */
function detached(value: string): string;
function detached(value: string | undefined): string | undefined;
function detached(value: string | undefined) {
  if (value === undefined) return value;
  // Both round trips are lossless: latin1 for one-byte text, utf16le for anything else.
  const encoding = /[^\x00-\xff]/.test(value) ? "utf16le" : "latin1";
  return Buffer.from(value, encoding).toString(encoding);
}

/** Keep OCR/transcript context inside its own page/section, never the whole book. */
export function sourceImageReferences(content: string, sourceImages: readonly string[] = []) {
  const key = createHash("sha256").update(JSON.stringify(sourceImages)).update("\n").update(content).digest("base64");
  let parsed = parsedReferences.get(key);
  if (parsed) {
    // Most recently used last, so eviction drops the oldest pages first.
    parsedReferences.delete(key);
    parsedReferences.set(key, parsed);
  } else {
    parsed = parseSourceImageReferences(content, sourceImages);
    if (parsed.size <= PARSED_REFERENCES_LIMIT / 4) {
      parsed = {
        // Keep each record's own key order; results are serialized as JSON.
        images: parsed.images.map(image => Object.fromEntries(Object.entries(image)
          .map(([field, value]) => [field, typeof value === "string" ? detached(value) : value])) as SourceImageReference),
        contexts: new Map([...parsed.contexts].map(([page, text]) => [page, detached(text)])),
        size: parsed.size,
      };
      parsedReferences.set(key, parsed);
      parsedReferencesSize += parsed.size;
      for (const [oldest, entry] of parsedReferences) {
        if (parsedReferencesSize <= PARSED_REFERENCES_LIMIT) break;
        parsedReferences.delete(oldest);
        parsedReferencesSize -= entry.size;
      }
    }
  }
  const { images, contexts } = parsed;
  // Callers own their copies; the cached records stay unchanged.
  return { images: images.map(image => ({ ...image })), pageContext: (page: number) => contexts.get(page) ?? "" };
}

function parseSourceImageReferences(content: string, sourceImages: readonly string[]): ParsedImageReferences {
  const tree = fromMarkdown(content);
  const definitions = new Map<string, string>();
  const sections: Section[] = [];
  let current: Section = { heading: "", start: 0, end: content.length, text: "" };
  let pageNumber: number | undefined;
  let timestamp: string | undefined;
  const headings: string[] = [];
  for (const block of tree.children) {
    if (block.type === "definition") definitions.set(block.identifier, block.url);
    if (block.type === "heading") {
      current.end = block.position?.start.offset ?? content.length;
      sections.push(current);
      const heading = words(block);
      const page = /^(?:page|frame)\s+(\d+)\b/i.exec(heading.trim());
      if (page) {
        pageNumber = Number(page[1]);
        timestamp = /\b\d{1,2}:\d{2}(?::\d{2})?\b/.exec(heading)?.[0];
      } else if (block.depth <= 2) {
        pageNumber = undefined;
        timestamp = undefined;
      }
      headings.length = block.depth - 1;
      headings[block.depth - 1] = heading;
      current = { heading: headings.filter(Boolean).join(" / "), start: block.position?.start.offset ?? 0,
        end: content.length, text: "", pageNumber, timestamp };
    } else if (block.type !== "definition") {
      current.text += `${words(block)}\n`;
    }
  }
  sections.push(current);
  const byPage = new Map<number, Section[]>();
  for (const section of sections) {
    if (section.pageNumber === undefined) continue;
    const group = byPage.get(section.pageNumber);
    if (group) group.push(section);
    else byPage.set(section.pageNumber, [section]);
  }
  const contexts = new Map<number, string>();
  const pageContext = (page: number) => {
    let text = contexts.get(page);
    if (text === undefined) {
      text = compactVisualText((byPage.get(page) ?? []).map(section => `${section.heading}\n${section.text}`).join("\n"));
      contexts.set(page, text);
    }
    return text;
  };
  const images: SourceImageReference[] = [];
  // The AST visits images in source order, including multiple images in one HTML block.
  let sectionIndex = 0;
  const add = (imagePath: string, caption: string, offset: number, extra = "") => {
    if (isTrackingPixel(imagePath)) return;
    while (sectionIndex + 1 < sections.length && offset >= sections[sectionIndex].end) sectionIndex++;
    const section = sections[sectionIndex];
    // A short section is useful in full; long OCR pages use the image's local text.
    const local = section.text.length <= 2400 ? section.text
      : words(fromMarkdown(content.slice(Math.max(section.start, offset - 1000), Math.min(section.end, offset + 1400))));
    const pathPage = /-page-(\d+)(?:[-.]|$)/i.exec(imagePath)?.[1];
    images.push({ imagePath, caption: caption || "Source image",
      context: compactVisualText(`${section.heading}\n${extra}\n${local}`),
      pageNumber: pathPage ? Number(pathPage) : section.pageNumber,
      timestamp: section.timestamp });
  };
  const htmlImages = (html: string, offset: number) => {
    type HtmlNode = DefaultTreeAdapterMap["node"];
    const htmlText = (node: HtmlNode): string => "value" in node ? node.value
      : "childNodes" in node ? node.childNodes.map(htmlText).join(" ") : "";
    const walk = (node: HtmlNode, caption = "") => {
      if ("tagName" in node && ["script", "style", "pre", "code"].includes(node.tagName)) return;
      if ("tagName" in node && node.tagName === "figure") caption = htmlText(node);
      if ("tagName" in node && node.tagName === "img") {
        const attr = (name: string) => node.attrs.find(item => item.name === name)?.value ?? "";
        if (attr("src")) add(attr("src"), attr("alt"), offset, caption);
      }
      if ("childNodes" in node) for (const child of node.childNodes) walk(child, caption);
    };
    walk(parseFragment(html));
  };
  const walk = (node: Root | RootContent) => {
    if (node.type === "code" || node.type === "inlineCode") return;
    const offset = node.position?.start.offset ?? 0;
    if (node.type === "image" || node.type === "imageReference") {
      const url = node.type === "image" ? node.url : definitions.get(node.identifier);
      if (url) add(url, node.alt ?? "", offset);
    } else if (node.type === "html" && /<img[\s/>]/i.test(node.value)) htmlImages(node.value, offset);
    if ("children" in node) for (const child of node.children) walk(child);
  };
  walk(tree);
  const seen = new Set(images.map(image => image.imagePath));
  for (const imagePath of sourceImages) {
    if (isTrackingPixel(imagePath)) continue;
    if (seen.has(imagePath)) continue;
    seen.add(imagePath);
    const page = /-page-(\d+)(?:[-.]|$)/i.exec(imagePath)?.[1];
    images.push({ imagePath, caption: page ? `Page ${Number(page)} snapshot` : "Source image",
      pageNumber: page ? Number(page) : undefined, timestamp: page ? byPage.get(Number(page))?.[0]?.timestamp : undefined,
      context: page ? pageContext(Number(page)) : "" });
  }
  // Resolve every page's context now so the cache does not keep the sections.
  let size = 0;
  for (const page of byPage.keys()) size += pageContext(page).length;
  for (const image of images) size += image.imagePath.length + image.caption.length + image.context.length + 64;
  return { images, contexts, size };
}

export function visualSearchTerms(query: string): string[] {
  const stop = new Set(["a", "an", "the", "of", "for", "to", "in", "on", "and", "me", "my", "show", "find", "what", "does", "do", "is", "look", "looks", "like", "image", "images", "picture", "pictures", "please"]);
  return [...new Set(query.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .split(/[^\p{L}\p{N}]+/u).filter(term => term && !stop.has(term)))];
}

// Ranking normalizes the same figure context several times per search, and
// again on the next search. Keep recent results, bounded by their total length.
const normalizedText = new Map<string, string>();
const NORMALIZED_TEXT_LIMIT = 8 * 1024 * 1024;
let normalizedTextSize = 0;

export function normalizeVisualSearchText(text: string): string {
  let normalized = normalizedText.get(text);
  if (normalized !== undefined) {
    normalizedText.delete(text);
    normalizedText.set(text, normalized);
    return normalized;
  }
  normalized = normalizeText(text);
  if (text.length <= 64 * 1024) {
    normalizedText.set(detached(text), detached(normalized));
    normalizedTextSize += text.length + normalized.length;
    for (const [oldest, value] of normalizedText) {
      if (normalizedTextSize <= NORMALIZED_TEXT_LIMIT) break;
      normalizedText.delete(oldest);
      normalizedTextSize -= oldest.length + value.length;
    }
  }
  return normalized;
}

function normalizeText(text: string): string {
  const folded = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  // Retain both spellings: a source may call a multilayer perceptron "multi-layer".
  const compounds = folded.match(/[\p{L}\p{N}]+(?:[-‐‑][\p{L}\p{N}]+)+/gu);
  const words = folded.replace(/[^\p{L}\p{N}]+/gu, " ");
  return compounds ? words + " " + compounds.map(word => word.replace(/[-‐‑]/g, "")).join(" ") : words;
}
