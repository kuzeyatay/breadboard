// Finds real pictures for a photo strip: figures from the reader's own Garden
// documents, and photos of named things. Server-only.
//
// Precision over coverage: a subject with no confident picture is left out,
// and a strip with nothing left is not shown. Sources, in order:
//   1. the reader's Gardens in scope for this chat: a figure whose own caption
//      or description (written when the document was read) carries every word
//      of the subject. Their documents use their course's notation, which a
//      figure from the web never does;
//   2. the Wikipedia article with that exact title (its lead image is of the
//      thing itself, which a text search over Commons never guaranteed);
//   3. Breadboard's web image search (Google when the profile has credentials,
//      otherwise the keyless backend), keeping only a result whose own title
//      names the thing, is large enough to look at, and whose pixels loaded.
// Ideas ("figures") are only ever looked up in the Gardens. What is found is a
// list of candidates; the caller asks the model which of them actually show
// what the question is about before anything is attached.
import type { FoundPhoto } from "./companion-decision.ts";

const HEADERS = { "User-Agent": "Breadboard (desktop app; photo strip for answers)" };
const NOT_A_PHOTO = /\.svg|icon|logo|locator|_map|map_|flag|seal|coat_of_arms|signature|diagram|chart/i;
const MAX_WEB_SEARCHES = 3;
/**
 * A Garden with a saved figure index answers at once. One read for the first
 * time takes as long as walking its pages does, and the read is started at the
 * beginning of the turn, so this is how long a finished answer waits for it.
 * The read carries on past this limit and is saved, so only that one turn can
 * miss its picture.
 */
const GARDEN_SEARCH_TIMEOUT_MS = 120_000;

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2);

/** A result's title must carry every distinctive word of the name ("Fisherman's Bastion" needs both). */
export function titleNames(title: string, name: string): boolean {
  const inTitle = new Set(words(title));
  const wanted = words(name);
  return wanted.length > 0 && wanted.every((word) => inTitle.has(word));
}

export interface WebImage {
  title: string;
  image: string;
  thumb: string;
  page?: string;
  site: string;
  w?: number;
  h?: number;
}

/** The first web result that is clearly a picture of `name`, from a site not used yet. */
export function pickWebImage(name: string, results: WebImage[], usedSites: Set<string>): WebImage | null {
  for (const item of results) {
    if (!titleNames(item.title, name)) continue;
    if (item.site && usedSites.has(item.site)) continue;
    if (item.w !== undefined && item.h !== undefined) {
      if (Math.min(item.w, item.h) < 300) continue;
      const ratio = item.w / item.h;
      // Banners and tall infographics crop badly in a strip and are rarely the thing itself.
      if (ratio > 2.4 || ratio < 0.5) continue;
    }
    if (NOT_A_PHOTO.test(item.image)) continue;
    return item;
  }
  return null;
}

/** One figure of a Garden document, as the Garden figure inventory lists it. */
export interface GardenFigure {
  gardenId: string;
  gardenName: string;
  pageTitle: string;
  imagePath?: string;
  caption: string;
  description?: string;
  /** Text read off the figure itself (labels, axis names). */
  visibleText?: string;
  /** Preserve the source's labels when a later description rewrote them. */
  sourceCaption?: string;
  sourceVisibleText?: string;
  type: string;
  availability: string;
  /** The Garden page the figure is on. */
  href?: string;
}

const stem = (word: string) => word.length <= 3 ? word
  : word.replace(/ies$/, "y").replace(/(ch|sh|ss|x|z)es$/, "$1").replace(/(?<![siu])s$/, "");
const photoKey = (url: string) => url.split("#", 1)[0].replaceAll(" ", "%20");
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "its", "their", "look", "looks", "like", "how", "what", "why"]);
// Two-letter technical terms distinguish RC from RL and AC from DC.
// Normalize accents and typographic variants before comparing OCR labels.
const figureTerms = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .split(/[^\p{L}\p{N}]+/u)
  .filter((word) => word.length > 1 && !STOP.has(word) && !/^(?:an|of|to|on|in|by|is|it|at|or|as|be|do|my)$/.test(word))
  .map(stem);

/**
 * How well a Garden figure's own text matches a subject, 0 when it should not
 * be offered. The figure must exist, be served by this app, and be a figure
 * and not a scan of a whole page. Its caption, description or visible text
 * (written when the document was read) must carry the subject's words: all of
 * a one- or two-word subject, two thirds of a longer one, so "QPSK decision
 * regions" finds a figure captioned "QPSK … decision boundary". Words that
 * only appear on the page around a picture do not count: they say what the
 * page is about, not what the picture shows. Whether a match really shows what
 * the question asks is the relevance check's call, not this one's.
 */
export function gardenFigureMatch(figure: GardenFigure, subject: string): number {
  if (figure.availability !== "available" || figure.type === "full_page_fallback") return 0;
  if (!figure.imagePath || !figure.imagePath.startsWith(`/${figure.gardenId}/assets/`) || figure.imagePath.includes("..")) return 0;
  const terms = [...new Set(figureTerms(subject))];
  if (!terms.length) return 0;
  const caption = new Set(figureTerms([figure.caption, figure.sourceCaption].join(" ")));
  const rest = new Set(figureTerms([figure.description, figure.visibleText, figure.sourceVisibleText].join(" ")));
  const inCaption = terms.filter((term) => caption.has(term)).length;
  const matches = (term: string) => caption.has(term) || rest.has(term);
  if (terms.some((term) => term.length === 2 && !matches(term))) return 0;
  const matched = terms.filter(matches).length;
  const needed = terms.length <= 2 ? terms.length : Math.ceil((terms.length * 2) / 3);
  // A caption that names the subject outranks a description that mentions it.
  return matched >= needed ? matched * 8 + inCaption * 4 : 0;
}

/** True when the URL answers with an image. A picture that will not load is not offered. */
export async function imageLoads(url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(url, {
      headers: HEADERS,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });
    const ok = response.ok && (response.headers.get("content-type") ?? "").startsWith("image/");
    await response.body?.cancel().catch(() => {});
    return ok;
  } catch {
    return false;
  }
}

async function wikipediaLeadImage(name: string, signal?: AbortSignal): Promise<{ url: string; href?: string; full?: string } | null> {
  const title = encodeURIComponent(name.replace(/ /g, "_"));
  const response = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${title}?redirect=true`, {
    headers: HEADERS,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
  });
  if (!response.ok) return null;
  const summary = await response.json() as {
    type?: string; title?: string; thumbnail?: { source?: string }; originalimage?: { source?: string }; content_urls?: { desktop?: { page?: string } };
  };
  // A disambiguation page's picture belongs to whichever meaning came first.
  if (summary.type === "disambiguation" || !summary.thumbnail?.source) return null;
  // A redirect can land on a broader article ("Chimney cake shop" → "Budapest").
  if (!titleNames(summary.title ?? "", name) && !titleNames(name, summary.title ?? "")) return null;
  if (NOT_A_PHOTO.test(summary.thumbnail.source)) return null;
  // The summary thumbnail is 320 px wide. Wikimedia serves only its standard
  // widths (640 px is refused with HTTP 400, which showed as blank photos), so
  // the sharper 500 px one is used when it loads, and the given one otherwise.
  const given = summary.thumbnail.source;
  const sharper = given.replace(/\/(\d+)px-/, (whole, size) => (Number(size) < 500 ? "/500px-" : whole));
  const url = sharper !== given && await imageLoads(sharper, signal) ? sharper : await imageLoads(given, signal) ? given : null;
  // For the viewer: 1280 px wide is one of Wikimedia's standard widths and large enough to fill a screen.
  const full = given.replace(/\/(\d+)px-/, "/1280px-");
  return url ? { url, href: summary.content_urls?.desktop?.page, ...(full !== url ? { full } : {}) } : null;
}

export type PhotoSearch = (query: string) => Promise<WebImage[]>;
/** Every figure of the Gardens in scope for this chat. Read once and reused: it serves all subjects. */
export type GardenSearch = () => Promise<GardenFigure[]>;

/** A found picture plus what the relevance check is told about it. */
export interface PhotoCandidate extends FoundPhoto {
  /** The name or figure subject it was found for. */
  subject: string;
  /** How its source describes it (a figure's description, a web page's title). */
  detail?: string;
}

const withTimeout = <T>(work: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([work.catch(() => fallback), new Promise<T>((resolve) => { const timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); })]);

/**
 * Candidate pictures, best source first for each subject, in the order the
 * subjects were given. `names` are things with a look (Garden, then Wikipedia,
 * then the web); `figures` are ideas a document would draw (Garden only).
 */
export async function findPhotos(input: {
  names: string[];
  figures?: string[];
  gardenSearch?: GardenSearch;
  webSearch?: PhotoSearch;
  signal?: AbortSignal;
  fetchLead?: (name: string) => Promise<{ url: string; href?: string; full?: string } | string | null>;
}): Promise<PhotoCandidate[]> {
  const figures = input.figures ?? [];
  const lead = input.fetchLead ?? ((name: string) => wikipediaLeadImage(name, input.signal));
  const found = new Map<string, PhotoCandidate[]>();
  const add = (subject: string, candidate: PhotoCandidate) => found.set(subject, [...(found.get(subject) ?? []), candidate]);

  // Do not send a name to an external service if a Garden already has it.
  const inventory = input.gardenSearch ? await withTimeout(input.gardenSearch(), GARDEN_SEARCH_TIMEOUT_MS, [] as GardenFigure[]) : [];
  for (const subject of inventory.length ? new Set([...figures, ...input.names]) : []) {
    const ranked = inventory
      .map((figure) => ({ figure, score: gardenFigureMatch(figure, subject) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    // An idea may be worth a few figures to choose from; a named thing needs one.
    const distinct = new Set<string>();
    for (const { figure } of ranked) {
      const key = photoKey(figure.imagePath!);
      if (distinct.has(key)) continue;
      distinct.add(key);
      add(subject, {
        subject, from: "garden", name: figure.caption.replace(/\s+/g, " ").trim().slice(0, 140) || subject, url: figure.imagePath!,
        source: `${figure.pageTitle} · ${figure.gardenName}`.slice(0, 120), ...(figure.href ? { href: figure.href } : {}),
        detail: [figure.sourceCaption, figure.description, figure.visibleText, figure.sourceVisibleText]
          .filter(Boolean).join(" · ").replace(/\s+/g, " ").slice(0, 400),
      });
      if (distinct.size === (figures.includes(subject) ? 3 : 1)) break;
    }
  }
  await Promise.all(input.names.filter((name) => !found.has(name)).map(async (name) => {
    const hit = await lead(name).catch(() => null);
    if (!hit) return;
    const { url, href, full } = typeof hit === "string" ? { url: hit, href: undefined, full: undefined } : hit;
    add(name, { subject: name, from: "wikipedia", name, url, source: "Wikipedia", ...(href ? { href } : {}), ...(full ? { full } : {}) });
  }));

  const usedSites = new Set<string>();
  let searches = 0;
  for (const name of input.names) {
    if (found.has(name) || !input.webSearch || searches >= MAX_WEB_SEARCHES) continue;
    searches += 1;
    try {
      const picked = pickWebImage(name, await input.webSearch(name), usedSites);
      if (!picked) continue;
      if (picked.site) usedSites.add(picked.site);
      add(name, {
        subject: name, from: "web", name,
        // The search engine's own thumbnail loads everywhere; original hosts often refuse hotlinks.
        url: picked.thumb || picked.image,
        ...(picked.site ? { source: picked.site } : {}), ...(picked.page ? { href: picked.page } : {}),
        // The original, for the viewer; if its host refuses, the viewer falls back to the thumbnail.
        ...(picked.thumb && picked.image && picked.image !== picked.thumb ? { full: picked.image } : {}),
        detail: picked.title.slice(0, 200),
      });
    } catch {
      // A search that fails leaves this name without a photo; the rest stand.
    }
  }
  const urls = new Set<string>();
  return [...figures, ...input.names].flatMap((subject) => found.get(subject) ?? []).filter((candidate) => {
    const key = photoKey(candidate.full || candidate.url);
    if (urls.has(key)) return false;
    urls.add(key);
    return true;
  });
}

/** Wikipedia's own picture of a named thing the answer talks about needs no second opinion. */
export const needsRelevanceCheck = (candidates: PhotoCandidate[]): boolean => candidates.some((candidate) => candidate.from !== "wikipedia");

export const PHOTO_SELECT_PROMPT = `You choose which found pictures go under a chat answer. Each is listed with where it is from and how its source describes it; you do not see the pixels, so judge by that description.
Keep a picture only if it directly shows what the question asks about and fits what the answer says. Leave out: a picture of something else that shares a word with the subject, the same word used in another field or course, an exam question or a table of text, a picture that needs the page around it to make sense, and anything the reader would have to wonder about.
Reply with a JSON array of the numbers to keep, best first, at most 6. Reply [] when none fits; no picture is better than a loosely related one.`;

/** The numbered list the relevance check reads. */
export function photoSelectionBrief(question: string, answer: string, candidates: PhotoCandidate[]): string {
  const where = (candidate: PhotoCandidate) => candidate.from === "garden" ? `from the reader's own documents: ${candidate.source ?? "a Garden page"}`
    : candidate.from === "wikipedia" ? `the Wikipedia article's own picture of "${candidate.subject}"`
      : `a web image from ${candidate.source ?? "a website"}`;
  return [
    `USER ASKED\n${question.slice(0, 2000)}`,
    `ANSWER\n${answer.slice(0, 5000)}`,
    `FOUND PICTURES\n${candidates.map((candidate, index) => `${index + 1}. looked for "${candidate.subject}"; ${where(candidate)}; caption: ${candidate.name}${candidate.detail ? `; described as: ${candidate.detail}` : ""}`).join("\n")}`,
  ].join("\n\n");
}

/** The pictures the check kept, in its order. An unreadable reply keeps nothing it was asked about. */
export function selectedPhotos(reply: string, candidates: PhotoCandidate[]): PhotoCandidate[] {
  const list = reply.match(/\[[\d\s,]*\]/)?.[0];
  if (!list) return [];
  const kept: PhotoCandidate[] = [];
  for (const number of JSON.parse(list) as number[]) {
    const candidate = candidates[number - 1];
    if (candidate && !kept.includes(candidate)) kept.push(candidate);
  }
  return kept.slice(0, 6);
}
