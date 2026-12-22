// Inspect preserved visual evidence without starting extraction or a Garden build.
import { decodeHTML } from "entities";
import { createHash } from "node:crypto";
import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { gardenDirectory } from "../garden-directory.ts";
import { gardenReadEntries, parseGardenReadNode, readGardenEntryText, type GardenReadEntry } from "./garden-reader.ts";
import type { KnowledgeNode } from "../knowledge.ts";
import type { SourceVisual } from "../source-visuals.ts";
import { sourceImageReferences, compactVisualText, visualSearchTerms, normalizeVisualSearchText, genericVisualCaption } from "./garden-visual-context.ts";
import { cachedVisualDescription, localGardenImage, loadVisualDescriptions, readVisualDescription, type VisualDescription, type VisualDescriptionCache } from "./garden-visual-descriptions.ts";

interface FigureCandidate {
  sourceVisualId?: string;
  caption: string;
  type: string;
  pageNumber?: number;
  imagePath?: string;
  unreliable?: boolean;
  context?: string;
  timestamp?: string;
  description?: string;
  visibleText?: string;
  sourceCaption?: string;
  sourceVisibleText?: string;
  descriptionSource?: "visual_detection" | "vision" | "source_caption" | "context_only";
}

function integer(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(0, Math.floor(n))) : fallback;
}

/** Resolve Markdown-relative image links before reusing them in another note. */
function gardenImagePath(gardenSlug: string, relPath: string, imagePath?: string): string | undefined {
  if (!imagePath || imagePath.startsWith("/")) return imagePath;
  if (/^[a-z][a-z\d+.-]*:|[\\\u0000-\u001f]/i.test(imagePath)) return imagePath;
  const directory = path.posix.dirname(`/${gardenSlug}/${relPath.replace(/\\/g, "/")}`);
  return path.posix.normalize(`${directory}/${imagePath}`);
}

async function readFigureCatalog(contentPath: string, gardenSlug: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const root = await fs.promises.realpath(gardenDirectory(gardenSlug, contentPath));
  let visuals: SourceVisual[] = [];
  let catalogWarning: string | undefined;
  try {
    const ledger = await fs.promises.realpath(path.join(root, ".breadboard", "source-visuals.json"));
    if (!ledger.startsWith(root + path.sep)) throw new Error("Visual catalog is outside this Garden.");
    const parsed = JSON.parse(await fs.promises.readFile(ledger, { encoding: "utf8", signal }));
    if (!Array.isArray(parsed)) throw new Error("Invalid visual catalog.");
    visuals = parsed.filter(row => row && typeof row.sourceId === "string" &&
      ["caption", "croppedImagePath", "pageImagePath", "type", "exactText", "sourceVisualId", "cropStatus"]
        .every(field => row[field] == null || typeof row[field] === "string") &&
      (row.pageNumber == null || Number.isFinite(row.pageNumber)));
    if (visuals.length < parsed.length) catalogWarning = "Skipped malformed source visual records. Other figures are still searchable.";
  } catch (error) {
    signal?.throwIfAborted();
    if (!["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code))) {
      catalogWarning = "The source visual catalog could not be read; only embedded Markdown images are listed.";
    }
  }
  return { root, visuals, catalogWarning };
}

async function readFigureDescriptions(root: string, catalogWarning?: string, imagePaths?: readonly string[], signal?: AbortSignal) {
  let descriptions: VisualDescriptionCache = new Map();
  try { descriptions = await loadVisualDescriptions(root, imagePaths, signal); }
  catch {
    signal?.throwIfAborted();
    catalogWarning = [catalogWarning, "Saved visual descriptions could not be read; source captions and context remain searchable."].filter(Boolean).join(" ");
  }
  return { catalogWarning, descriptions };
}

function figureCandidates(gardenSlug: string, node: KnowledgeNode, visuals: SourceVisual[], args: Record<string, unknown>) {
  const sourceId = node.type === "source-document" ? node.slug
    : path.posix.basename(node.sourceDocument.replace(/\\/g, "/")).replace(/\.md$/i, "") || node.slug;
  const sourceVisuals = visuals.filter((visual) => visual?.sourceId === sourceId);
  // Most learning notes have no figures. Avoid parsing their full Markdown AST
  // just to discover that; the parser still decides which image syntax is real.
  if (!sourceVisuals.length && !node.sourceImages?.length &&
    !node.content.includes("![") && !/<img[\s/>]/i.test(node.content)) return [];
  const references = sourceImageReferences(node.content, node.sourceImages);
  const candidates: FigureCandidate[] = sourceVisuals
    .map((visual) => ({ sourceVisualId: visual.sourceVisualId, caption: visual.caption || "Source figure",
      type: visual.croppedImagePath ? visual.type : "full_page_fallback", pageNumber: visual.pageNumber,
      imagePath: visual.croppedImagePath || visual.pageImagePath,
      unreliable: visual.cropStatus === "omitted_unreliable",
      context: references.pageContext(visual.pageNumber), visibleText: visual.exactText,
      descriptionSource: genericVisualCaption(visual.caption ?? "") ? "context_only" : "visual_detection",
    }));
  for (const candidate of candidates) candidate.imagePath = gardenImagePath(gardenSlug, node.relPath, candidate.imagePath);
  const knownPaths = new Map(candidates.map((candidate) => [candidate.imagePath, candidate]));
  for (const reference of references.images) {
    const candidate: FigureCandidate = { ...reference,
      type: /-page-\d+\.(png|jpe?g|webp)$/i.test(reference.imagePath) ? "full_page_fallback" : "image",
      descriptionSource: genericVisualCaption(reference.caption)
        ? "context_only" : "source_caption" };
    candidate.imagePath = gardenImagePath(gardenSlug, node.relPath, candidate.imagePath);
    const existing = knownPaths.get(candidate.imagePath);
    if (existing) {
      existing.context = compactVisualText(`${existing.context ?? ""}\n${candidate.context ?? ""}`);
      existing.timestamp ??= candidate.timestamp;
    } else { candidates.push(candidate); knownPaths.set(candidate.imagePath, candidate); }
  }
  const pageStart = integer(args.pageStart, 0);
  const pageEnd = integer(args.pageEnd, Number.MAX_SAFE_INTEGER);
  return candidates.filter((candidate) =>
    ((args.pageStart === undefined && args.pageEnd === undefined) ||
      (candidate.pageNumber !== undefined && candidate.pageNumber >= pageStart && candidate.pageNumber <= pageEnd)));
}

function describedFigure(candidate: FigureCandidate, description: VisualDescription): FigureCandidate {
  return { ...candidate, caption: description.caption, description: description.description,
    visibleText: description.visibleText, descriptionSource: "vision",
    sourceCaption: candidate.caption !== description.caption ? candidate.caption : undefined,
    sourceVisibleText: candidate.visibleText !== description.visibleText ? candidate.visibleText : undefined };
}

async function renderFigure(root: string, gardenSlug: string, candidate: FigureCandidate, descriptions: VisualDescriptionCache) {
  const asset = !candidate.unreliable ? await localGardenImage(root, gardenSlug, candidate.imagePath) : null;
  const available = Boolean(asset);
  const description = asset && candidate.imagePath ? await readVisualDescription(root, candidate.imagePath, asset, descriptions) : null;
  if (description) candidate = describedFigure(candidate, description);
  const caption = candidate.caption.replace(/[\\\[\]\r\n]/g, " ").replace(/\s+/g, " ").trim();
  // Angle brackets preserve spaces/parentheses in observed asset paths.
  const url = candidate.imagePath?.replace(/</g, "%3C").replace(/>/g, "%3E");
  return { ...candidate, unreliable: undefined,
    availability: candidate.unreliable ? "omitted_unreliable" : available ? "available" : "missing_or_not_local",
    markdown: available ? `![${caption}](<${url}>)` : null,
  };
}

function matchScore(figure: FigureCandidate, node: KnowledgeNode, terms: string[]): number {
  if (!terms.length) return 1;
  const direct = normalizeVisualSearchText([figure.caption, figure.sourceCaption, figure.description,
    figure.visibleText, figure.sourceVisibleText, figure.sourceVisualId].join(" "));
  const context = normalizeVisualSearchText(figure.context ?? "");
  const metadata = normalizeVisualSearchText(`${figure.imagePath ?? ""} ${node.title} ${node.relPath}`);
  let score = 0;
  for (const term of terms) {
    if (direct.includes(term)) score += 8;
    else if (context.includes(term)) score += 3;
    else if (metadata.includes(term)) score++;
    else return 0;
  }
  return score;
}

function plausibleFigures(node: KnowledgeNode, candidates: FigureCandidate[], descriptions: VisualDescriptionCache, terms: string[]) {
  // A saved description may be stale, so either its text OR the original source
  // can admit a candidate. Only renderFigure's asset checks establish evidence.
  return candidates.filter(candidate => {
    if (matchScore(candidate, node, terms)) return true;
    const description = cachedVisualDescription(candidate.imagePath ?? "", descriptions);
    return description && matchScore(describedFigure(candidate, description), node, terms);
  });
}

async function matchingFigures(root: string, gardenSlug: string, node: KnowledgeNode,
  plausible: FigureCandidate[], descriptions: VisualDescriptionCache, terms: string[], signal?: AbortSignal) {
  const matches = [];
  for (let start = 0; start < plausible.length; start += 16) {
    signal?.throwIfAborted();
    const batch = await Promise.all(plausible.slice(start, start + 16).map(async candidate => {
      const figure = await renderFigure(root, gardenSlug, candidate, descriptions);
      return { ...figure, score: matchScore(figure, node, terms) };
    }));
    matches.push(...batch.filter(figure => figure.score > 0));
  }
  return matches;
}

/** Rank against full page context, but return a preview instead of repeating it per image. */
function figurePreview<T extends FigureCandidate>(figure: T): T & { contextTruncated?: boolean } {
  if (!figure.context || figure.context.length <= 320) return figure;
  return { ...figure, context: `${figure.context.slice(0, 319).replace(/[\uD800-\uDBFF]$/, "")}…`, contextTruncated: true };
}

function selectSnapshots<T extends { type: string; availability: string }>(figures: T[], args: Record<string, unknown>): T[] {
  if (args.includePageSnapshots === true) return figures;
  const crops = figures.filter(figure => figure.type !== "full_page_fallback");
  // A source with no usable matching crop can still answer via its page/frame.
  if (args.includePageSnapshots !== false && typeof args.query === "string" && args.query.trim() &&
    !crops.some(figure => figure.availability === "available")) return figures;
  return crops;
}

function rankedFigures<T extends { type: string; availability: string; score: number }>(figures: T[], args: Record<string, unknown>) {
  const selected = selectSnapshots(figures, args);
  if (typeof args.query === "string" && args.query.trim()) {
    selected.sort((a, b) => Number(b.availability === "available") - Number(a.availability === "available") || b.score - a.score);
  }
  return selected;
}

export async function gardenSourceFigures(contentPath: string, gardenSlug: string, node: KnowledgeNode, args: Record<string, unknown>, signal?: AbortSignal) {
  if (args.pdfPage !== undefined) {
    // The page comes from the authorized PDF itself. A figure catalogue
    // can span an entire course and cannot establish or change these pixels.
    signal?.throwIfAborted();
    const root = await fs.promises.realpath(gardenDirectory(gardenSlug, contentPath));
    if (args.imagePath !== undefined) throw new Error("Choose pdfPage or imagePath for one inspection.");
    if (typeof args.pdfPage !== "number" || !Number.isInteger(args.pdfPage) || args.pdfPage < 1) {
      throw new Error("pdfPage must be a positive integer.");
    }
    const asset = await localGardenImage(root, gardenSlug, node.sourcePdf);
    if (!asset || !/\.pdf$/i.test(asset)) throw new Error("This page has no preserved PDF in the authorized Garden.");
    if ((await fs.promises.stat(asset)).size > 128 * 1024 * 1024) throw new Error("PDF exceeds the inspection size limit.");
    const { renderInspectionPdfPage } = await import("./image-inspection.ts");
    const figure: FigureCandidate = { type: "pdf_page", caption: `Source PDF page ${args.pdfPage}`, pageNumber: args.pdfPage };
    return { slug: node.slug, relPath: node.relPath, sourcePdf: node.sourcePdf,
      anchors: node.sourceAnchors.slice(0, 12),
      figures: [{ ...figure, availability: "available", markdown: null }], total: 1, offset: 0, nextOffset: null,
      ...await renderInspectionPdfPage(await fs.promises.readFile(asset, { signal }), args.pdfPage, args) };
  }
  const catalog = await readFigureCatalog(contentPath, gardenSlug, signal);
  const { root, visuals } = catalog;
  if (args.imagePath !== undefined) {
    if (typeof args.imagePath !== "string") throw new Error("Choose an imagePath from this page's figure inventory.");
    const candidate = figureCandidates(gardenSlug, node, visuals, {}).find(figure => figure.imagePath === args.imagePath);
    if (!candidate || candidate.unreliable) throw new Error("That image is not an inspectable figure on this page.");
    const asset = await localGardenImage(root, gardenSlug, candidate.imagePath);
    if (!asset) throw new Error("This figure's image is unavailable in the authorized Garden.");
    if ((await fs.promises.stat(asset)).size > 20 * 1024 * 1024) throw new Error("Image exceeds the inspection size limit.");
    const { descriptions } = await readFigureDescriptions(root, catalog.catalogWarning, [args.imagePath], signal);
    const { renderInspectionImage } = await import("./image-inspection.ts");
    return { slug: node.slug, relPath: node.relPath, sourcePdf: node.sourcePdf,
      anchors: node.sourceAnchors.slice(0, 12),
      figures: [figurePreview(await renderFigure(root, gardenSlug, candidate, descriptions))],
      total: 1, offset: 0, nextOffset: null,
      ...await renderInspectionImage(await fs.promises.readFile(asset, { signal }), args),
    };
  }
  const terms = visualSearchTerms(typeof args.query === "string" ? args.query : "");
  const offset = integer(args.offset, 0);
  const limit = Math.max(1, integer(args.limit, 12, 50));
  const candidates = figureCandidates(gardenSlug, node, visuals, args);
  const inventory = candidates.filter(candidate => args.includePageSnapshots === true || candidate.type !== "full_page_fallback");
  const selected = terms.length ? candidates : inventory.slice(offset, offset + limit);
  const { descriptions, catalogWarning } = await readFigureDescriptions(root, catalog.catalogWarning,
    selected.flatMap(candidate => candidate.imagePath && !candidate.unreliable ? [candidate.imagePath] : []), signal);
  if (!terms.length) {
    const figures = await Promise.all(selected.map(candidate => renderFigure(root, gardenSlug, candidate, descriptions)));
    return { slug: node.slug, relPath: node.relPath, sourcePdf: node.sourcePdf,
      anchors: node.sourceAnchors.slice(0, 12), figures: figures.map(figurePreview), total: inventory.length, offset,
      nextOffset: offset + limit < inventory.length ? offset + limit : null,
      ...(catalogWarning ? { warning: catalogWarning } : {}) };
  }
  const plausible = plausibleFigures(node, candidates, descriptions, terms);
  const rendered = await matchingFigures(root, gardenSlug, node, plausible, descriptions, terms, signal);
  const matches = rankedFigures(rendered, args);
  const figures = matches.slice(offset, offset + limit).map(figurePreview);
  return { slug: node.slug, relPath: node.relPath, sourcePdf: node.sourcePdf,
    anchors: node.sourceAnchors.slice(0, 12), figures, total: matches.length, offset,
    nextOffset: offset + limit < matches.length ? offset + limit : null,
    ...(catalogWarning ? { warning: catalogWarning } : {}),
  };
}

const letterOrNumber = /^[\p{L}\p{N}]$/u;
const letterOrNumberCodePoints = new Map<number, boolean>();

/** Same result as `s.replace(/[^\p{L}\p{N}]+/gu, "")`, which took ~0.4 s on an 8 MB source book. */
function lettersAndNumbers(s: string): string {
  const kept: string[] = [];
  let start = -1;
  for (let i = 0; i < s.length;) {
    const code = s.charCodeAt(i);
    let width = 1;
    let keep: boolean;
    if (code < 0x80) {
      keep = (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a);
    } else {
      const point = s.codePointAt(i)!;
      if (point > 0xffff) width = 2;
      let cached = letterOrNumberCodePoints.get(point);
      // A lone surrogate is never a letter or number, exactly as with the regex.
      if (cached === undefined) letterOrNumberCodePoints.set(point, cached = letterOrNumber.test(String.fromCodePoint(point)));
      keep = cached;
    }
    if (keep) { if (start < 0) start = i; }
    else if (start >= 0) { kept.push(s.slice(start, i)); start = -1; }
    i += width;
  }
  if (start === 0) return s;
  if (start > 0) kept.push(s.slice(start));
  return kept.join("");
}

// A page can match a term via its text, its source ledger, or a saved description
// of an image it embeds. Reject impossible pages before building their Markdown trees.
function figurePageFilter(terms: string[], slug: string, visuals: SourceVisual[], descriptions: VisualDescriptionCache) {
  const defaults = normalizeVisualSearchText(`${slug} assets Source image Source figure Page snapshot`);
  const required = terms.filter(term => !defaults.includes(term) && !/\d/.test(term))
    .map(term => ({ term, imageNames: new Set<string>() }));
  if (!required.length) return undefined;
  const fold = (s: string) => lettersAndNumbers(s.normalize("NFKD").toLowerCase());
  const ledger = new Map<string, string[]>();
  for (const visual of visuals) {
    if (!visual) continue;
    const text = [visual.caption, visual.exactText, visual.sourceVisualId, visual.croppedImagePath || visual.pageImagePath].join(" ");
    const source = ledger.get(visual.sourceId);
    if (source) source.push(text);
    else ledger.set(visual.sourceId, [text]);
  }
  for (const imagePath of descriptions.keys()) {
    const record = cachedVisualDescription(imagePath, descriptions);
    if (!record) continue;
    const text = normalizeVisualSearchText(`${record.caption} ${record.description} ${record.visibleText}`);
    for (const { term, imageNames } of required) {
      if (text.includes(term)) imageNames.add(fold(path.posix.basename(imagePath)));
    }
  }
  return (node: KnowledgeNode) => {
    const raw = [node.relPath, node.title, node.content, ...(node.sourceImages ?? []),
      ...(node.type === "source-document" ? ledger.get(node.slug) ?? [] : [])].join(" ");
    const decoded = raw.includes("&") ? decodeHTML(raw) : raw;
    const text = decoded === raw ? fold(raw) : fold(raw) + " " + fold(decoded);
    return required.every(({ term, imageNames }) => {
      if (text.includes(term)) return true;
      for (const name of imageNames) if (text.includes(name)) return true;
      return false;
    });
  };
}

async function* figurePages(root: string, entries: GardenReadEntry[], visuals: SourceVisual[],
  options: { filter?: (node: KnowledgeNode) => boolean; signal?: AbortSignal; withImages?: Set<string>; onUnreadable?: () => void } = {}) {
  const { filter, signal, withImages, onUnreadable } = options;
  const sourceIds = new Set(visuals.map(visual => visual?.sourceId));
  entries.sort((a, b) => Number(b.relPath.startsWith("sources/")) - Number(a.relPath.startsWith("sources/")) || a.relPath.localeCompare(b.relPath));
  for (let start = 0; start < entries.length; start += 32) {
    signal?.throwIfAborted();
    const pages = await Promise.all(entries.slice(start, start + 32).map(async entry => {
      try {
        const { rawContent } = await readGardenEntryText(root, entry, signal);
        if (!sourceIds.has(entry.slug) && !rawContent.includes("![") &&
          !rawContent.includes("source_images") && !/<img[\s/>]/i.test(rawContent)) return null;
        const node = parseGardenReadNode(entry, rawContent);
        if (node.internal === "true" || node.draft === "true") return null;
        withImages?.add(entry.relPath);
        return !filter || filter(node) ? node : null;
      } catch (error) {
        const code = String((error as NodeJS.ErrnoException).code);
        if (["ENOENT", "ENOTDIR"].includes(code)) return null;
        if (onUnreadable && ["EACCES", "EPERM", "EBUSY", "EISDIR"].includes(code)) {
          onUnreadable();
          return null;
        }
        throw error;
      }
    }));
    signal?.throwIfAborted();
    for (const page of pages) if (page) yield page;
  }
}

/** One catalog read per Garden for durable backfills, with source-first deduplication. */
export async function* inventoryGardenSourceFigures(contentPath: string, gardenSlug: string) {
  const { root, visuals } = await readFigureCatalog(contentPath, gardenSlug);
  const { descriptions } = await readFigureDescriptions(root);
  const entries = await gardenReadEntries(contentPath, gardenSlug, undefined, { includeIndexes: true });
  const seen = new Set<string>();
  for await (const node of figurePages(root, entries, visuals)) {
    for (const candidate of figureCandidates(gardenSlug, node, node.type === "source-document" ? visuals : [], {})) {
      const key = candidate.imagePath || `${node.relPath}:${candidate.sourceVisualId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      yield { root, node, figure: await renderFigure(root, gardenSlug, candidate, descriptions) };
    }
  }
}

interface GardenSearchPages {
  revision: string;
  withImages: Set<string>;
  queries: Map<string, Set<string>>;
}
const searchPages = new Map<string, GardenSearchPages>();

// Cache the pages worth opening for a repeated query or its next results page.
// The files in those pages are always inspected live. A changed image can make
// a previously stale description valid, so retain every plausible page.
async function searchRevision(root: string, entries: GardenReadEntry[], visuals: SourceVisual[], descriptions: VisualDescriptionCache, signal?: AbortSignal) {
  const hash = createHash("sha256").update(JSON.stringify(visuals));
  for (const key of [...descriptions.keys()].sort()) hash.update(JSON.stringify(descriptions.get(key)));
  for (let start = 0; start < entries.length; start += 64) {
    signal?.throwIfAborted();
    const stamps = await Promise.all(entries.slice(start, start + 64).map(async entry => {
      try {
        const stat = await fs.promises.lstat(path.join(root, entry.relPath));
        return [entry.relPath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
      } catch (error) {
        const code = String((error as NodeJS.ErrnoException).code);
        if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EBUSY"].includes(code)) return [entry.relPath, code];
        throw error;
      }
    }));
    hash.update(JSON.stringify(stamps));
  }
  return hash.digest("hex");
}

/** Search only the Gardens authorized by the caller; assets stay in their source Garden. */
export async function searchGardenSourceFigures(
  contentPath: string,
  gardens: readonly { slug: string; name: string }[],
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const offset = integer(args.offset, 0);
  const limit = Math.max(1, integer(args.limit, 12, 50));
  const terms = visualSearchTerms(typeof args.query === "string" ? args.query : "");
  const figures = [];
  const warnings: { gardenId: string; warning: string }[] = [];
  for (const garden of gardens) {
    let catalog: Awaited<ReturnType<typeof readFigureCatalog>>;
    let entries: Awaited<ReturnType<typeof gardenReadEntries>>;
    try {
      catalog = await readFigureCatalog(contentPath, garden.slug, signal);
      entries = await gardenReadEntries(contentPath, garden.slug, undefined, { includeIndexes: true, signal });
    } catch {
      signal?.throwIfAborted();
      warnings.push({ gardenId: garden.slug, warning: "This Garden could not be read; other authorized Gardens were still searched." });
      continue;
    }
    const { root, visuals } = catalog;
    const { catalogWarning, descriptions } = await readFigureDescriptions(root, catalog.catalogWarning, undefined, signal);
    if (catalogWarning) warnings.push({ gardenId: garden.slug, warning: catalogWarning });
    // Prefer the original source when the same image is reused by other notes.
    const seen = new Set<string>();
    const key = JSON.stringify({ slug: garden.slug, terms, pageStart: args.pageStart, pageEnd: args.pageEnd });
    const revision = await searchRevision(root, entries, visuals, descriptions, signal);
    const previous = searchPages.get(root);
    const current = previous?.revision === revision ? previous : undefined;
    const index: GardenSearchPages = current ?? { revision, withImages: new Set(), queries: new Map() };
    const saved = current?.queries.get(key);
    if (current) {
      const candidates = saved ?? current.withImages;
      entries = entries.filter(entry => candidates.has(entry.relPath));
    }
    const filter = saved ? undefined : figurePageFilter(terms, garden.slug, visuals, descriptions);
    const paths = new Set<string>();
    let unreadable = 0;
    for await (const node of figurePages(root, entries, visuals, { filter, signal,
      withImages: current ? undefined : index.withImages, onUnreadable: () => { unreadable++; } })) {
      // Lessons only inherit figures they actually embed from the source.
      const candidates = figureCandidates(garden.slug, node, node.type === "source-document" ? visuals : [], args);
      const plausible = plausibleFigures(node, candidates, descriptions, terms);
      if (plausible.length) paths.add(node.relPath);
      const unseen = plausible.filter(candidate => !seen.has(candidate.imagePath || `${node.relPath}:${candidate.sourceVisualId}`));
      for (const figure of await matchingFigures(root, garden.slug, node, unseen, descriptions, terms, signal)) {
        const key = figure.imagePath || `${node.relPath}:${figure.sourceVisualId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        figures.push({
          ...figure,
          gardenId: garden.slug, gardenName: garden.name,
          pageSlug: node.folder && !/[%#?]/.test(node.relPath) ? node.relPath.replace(/\.md$/i, "") : node.relPath,
          relPath: node.relPath, pageTitle: node.title,
          sourcePdf: node.sourcePdf, anchors: node.sourceAnchors.slice(0, 12),
        });
      }
    }
    if (unreadable) {
      warnings.push({ gardenId: garden.slug, warning: `Skipped ${unreadable} unreadable Garden page(s).` });
      continue;
    }
    if (!saved && paths.size <= 512) {
      index.queries.set(key, paths);
      if (index.queries.size > 8) index.queries.delete(index.queries.keys().next().value!);
    }
    if (!current && index.withImages.size <= 10_000) {
      searchPages.set(root, index);
      if (searchPages.size > 64) searchPages.delete(searchPages.keys().next().value!);
    }
  }
  signal?.throwIfAborted();
  const selected = rankedFigures(figures, args);
  const total = selected.length;
  return { figures: selected.slice(offset, offset + limit).map(figurePreview), total, offset, nextOffset: offset + limit < total ? offset + limit : null,
    ...(warnings.length ? { warnings } : {}),
  };
}
