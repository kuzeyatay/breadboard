import { pdfReadingPositionKey } from "./pdf-reading-position.ts";

/**
 * Reading time is evidence of exposure, not of understanding. Breadboard uses
 * it to guess what the reader has met before, so that an answer can remind
 * instead of re-teaching, or teach instead of assuming. Time counts only while
 * the reader is plausibly reading: the page is on screen and there was input
 * in it recently. A still reader is credited for at most READING_IDLE_MS, so
 * walking away undercounts rather than overcounts.
 *
 * Kept free of DOM and database imports: the Garden reader script, the PDF
 * viewer, the chat transcripts and the server all share these rules.
 */
/** Garden note sections, PDF pages, websites, and Bread's saved answers in chats. */
export type ReadingKind = "garden" | "pdf" | "web" | "chat";
export const READING_KINDS: readonly ReadingKind[] = ["garden", "pdf", "web", "chat"];

/** Input older than this ends a reading stretch. */
export const READING_IDLE_MS = 60_000;
/** Silent reading of expository text. Brysbaert (2019) puts adult non-fiction
 * reading at about 238 words a minute; technical material is slower. */
export const READING_WORDS_PER_MINUTE = 200;
/** Coming back to a section after this long starts a new reading session. */
export const READING_SESSION_GAP_MS = 30 * 60_000;
/** How often an open page reports what it has gathered. */
export const READING_FLUSH_MS = 30_000;
/** One report can carry at most this much time for one section. */
export const MAX_SECTION_MS_PER_REPORT = 15 * 60_000;
export const MAX_READING_SECTIONS = 80;
export const MAX_READING_REPORT_BYTES = 96 * 1024;
const LIMITS = { source: 2048, key: 300, title: 300, heading: 300, excerpt: 1200 } as const;

export interface ReadingSectionReport {
  /** Stable id inside the source: a heading id, "p12" for a PDF page, "" for the part before any heading. */
  key: string;
  heading: string;
  /** Words in the section, so time can be compared with reading speed. 0 = unknown. */
  words: number;
  /** Attended milliseconds since the previous report. */
  ms: number;
  /** Websites only: a short sample of the text that was on screen. */
  excerpt: string;
}

export interface ReadingReport {
  kind: ReadingKind;
  /** garden: "<garden>/<page path>"; pdf: the viewer's local source path; web: the page URL. */
  source: string;
  title: string;
  sections: ReadingSectionReport[];
}

export type ReadingDepth = "glanced" | "skimmed" | "read";

export function expectedReadingMs(words: number): number {
  return words > 0 ? (words / READING_WORDS_PER_MINUTE) * 60_000 : 0;
}

/** 1.0 means enough attended time to read the words once at a normal pace. */
export function readingCoverage(activeMs: number, words: number): number | null {
  const expected = expectedReadingMs(words);
  return expected > 0 ? Math.round((activeMs / expected) * 100) / 100 : null;
}

/** Thresholds lean low on purpose: re-reading or slow reading is common,
 * and a section read at well under half speed was most likely skimmed. */
export function readingDepth(activeMs: number, words: number): ReadingDepth {
  const coverage = readingCoverage(activeMs, words);
  if (coverage === null) return activeMs >= 60_000 ? "read" : activeMs >= 15_000 ? "skimmed" : "glanced";
  return coverage >= 0.6 ? "read" : coverage >= 0.25 ? "skimmed" : "glanced";
}

export function countWords(text: string): number {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}'’\-.]*/gu)?.length ?? 0;
}

export function cleanReadingText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src|_hsenc|_hsmi|yclid)$/i;

/** One page, one key: no fragment, no credentials, no tracking parameters. */
export function normalizeWebReadingUrl(input: unknown): string | null {
  if (typeof input !== "string" || input.length > LIMITS.source * 2) return null;
  let url: URL;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  url.username = "";
  url.password = "";
  for (const name of [...url.searchParams.keys()]) if (TRACKING_PARAMS.test(name)) url.searchParams.delete(name);
  url.searchParams.sort();
  const href = url.href;
  return href.length <= LIMITS.source ? href : null;
}

/** "<garden>/<page path>", in the same shape the Garden reader uses for its page slug. */
export function gardenReadingSource(input: unknown): { gardenSlug: string; source: string } | null {
  if (typeof input !== "string" || input.length > 1000) return null;
  const parts = input.split("/");
  if (parts.length < 2 || parts.some(part => !part || part.startsWith(".") || part.includes(":") || /[\\\p{Cc}]/u.test(part))) return null;
  return { gardenSlug: parts[0], source: input };
}

/**
 * A saved Bread answer, by the public id both chat transcripts carry
 * (`msg_` plus its conversation_messages row id). One row per answer: the
 * server takes its words and title from the stored message.
 */
export function chatReadingSource(input: unknown): string | null {
  if (typeof input !== "string" || !/^msg_[1-9][0-9]{0,15}$/u.test(input)) return null;
  return Number.isSafeInteger(Number(input.slice(4))) ? input : null;
}

export function readingSource(kind: ReadingKind, input: unknown): string | null {
  if (kind === "chat") return chatReadingSource(input);
  if (kind === "garden") return gardenReadingSource(input)?.source ?? null;
  if (kind === "pdf") return pdfReadingPositionKey(input);
  return normalizeWebReadingUrl(input);
}

/** Validates a report from a page or the desktop browser; duplicate sections are merged. */
export function parseReadingReport(body: unknown): ReadingReport | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !READING_KINDS.includes(kind as ReadingKind)) return null;
  const source = readingSource(kind as ReadingKind, record.source);
  if (!source || !Array.isArray(record.sections) || record.sections.length > MAX_READING_SECTIONS) return null;
  const sections = new Map<string, ReadingSectionReport>();
  for (const raw of record.sections) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const section = raw as Record<string, unknown>;
    if (typeof section.key !== "string" || section.key.length > LIMITS.key) return null;
    const ms = section.ms;
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 1 || ms > MAX_SECTION_MS_PER_REPORT) return null;
    const words = section.words ?? 0;
    if (typeof words !== "number" || !Number.isSafeInteger(words) || words < 0 || words > 2_000_000) return null;
    // A chat answer is read as a whole; the server fills its words.
    const key = kind === "chat" ? "" : cleanReadingText(section.key, LIMITS.key);
    const previous = sections.get(key);
    sections.set(key, {
      key,
      heading: cleanReadingText(section.heading, LIMITS.heading) || previous?.heading || "",
      words: words || previous?.words || 0,
      ms: Math.min(MAX_SECTION_MS_PER_REPORT, ms + (previous?.ms ?? 0)),
      excerpt: kind === "web" ? (cleanReadingText(section.excerpt, LIMITS.excerpt) || previous?.excerpt || "") : "",
    });
  }
  if (!sections.size) return null;
  return { kind: kind as ReadingKind, source, title: cleanReadingText(record.title, LIMITS.title), sections: [...sections.values()] };
}

/**
 * Credits one stretch of attended time to the sections on screen, in
 * proportion to how many of their words are visible. With no visible words
 * (a figure, a blank page) the visible area decides instead.
 */
export function shareVisibleTime<T extends { words: number; visibleFraction: number }>(
  sections: T[], elapsedMs: number,
): Array<{ section: T; ms: number }> {
  const visible = sections.filter(section => section.visibleFraction > 0);
  if (!visible.length || elapsedMs <= 0) return [];
  const weight = (section: T) => section.words * section.visibleFraction;
  const totalWords = visible.reduce((sum, section) => sum + weight(section), 0);
  const totalArea = visible.reduce((sum, section) => sum + section.visibleFraction, 0);
  return visible.map(section => ({
    section,
    ms: totalWords > 0 ? (elapsedMs * weight(section)) / totalWords : (elapsedMs * section.visibleFraction) / totalArea,
  })).filter(share => share.ms > 0);
}
