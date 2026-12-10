import type { WebContents } from "electron";

/**
 * Reading time on websites in Breadboard's own browser, for the dashboard's
 * estimate of what the reader has met (see dashboard/src/lib/reading-dwell.ts).
 *
 * Only the page in front of an attended window counts, and only while there
 * was recent input. Private tabs, AI-run tabs, Breadboard's own pages and
 * local servers are never read. A probe in an isolated world (page scripts
 * cannot see or change it) reports the headings and text on screen; each
 * stretch of time goes to those sections in proportion to their visible words.
 * Pages glanced at for less than MIN_REPORT_MS in total are never sent.
 */
export interface WebReadingTarget {
  /** The untrusted page. */
  page: WebContents;
  /** Trusted Breadboard contents; its session carries the dashboard sign-in. */
  chrome: WebContents;
  shellUrl: string;
  url: string;
  title: string;
}

export const WEB_READING_TICK_MS = 5_000;
export const WEB_READING_FLUSH_MS = 60_000;
export const WEB_READING_MIN_REPORT_MS = 15_000;
const READING_WORLD = 1_006;
const MAX_EXCERPT = 1_200;
const MAX_SECTIONS = 80;

interface SectionState { heading: string; words: number; ms: number; excerpt: string }
interface Visit {
  url: string;
  title: string;
  chrome: WebContents;
  shellUrl: string;
  totalMs: number;
  reported: boolean;
  sections: Map<string, SectionState>;
  lastSeen: number;
}
export interface ProbeSection { heading: string; words: number; visibleFraction: number; text: string }

/** Runs inside the page, in an isolated world. Returns the sections on screen. */
export const WEB_READING_PROBE = `(() => {
  const root = document.querySelector("article, main, [role=main]") || document.body;
  if (!root) return [];
  // Sign-in and payment pages: time only, never their text.
  const sensitive = Boolean(document.querySelector("input[type=password], input[autocomplete^=cc-]"));
  const blocks = root.querySelectorAll("h1, h2, h3, h4, p, li, pre, blockquote, td, dd, figcaption");
  const height = window.innerHeight;
  let first = blocks.length;
  for (let low = 0, high = blocks.length - 1; low <= high;) {
    const middle = (low + high) >> 1;
    if (blocks[middle].getBoundingClientRect().bottom <= 0) low = middle + 1; else { first = middle; high = middle - 1; }
  }
  let heading = "";
  for (let index = first - 1; index >= 0; index--) {
    if (!sensitive && /^H[1-4]$/.test(blocks[index].tagName)) { heading = blocks[index].innerText.replace(/\\s+/g, " ").trim().slice(0, 300); break; }
  }
  const sections = [];
  let current = { heading, words: 0, area: 0, text: "" };
  for (let index = first; index < blocks.length; index++) {
    const block = blocks[index];
    const box = block.getBoundingClientRect();
    if (box.top >= height) break;
    if (box.height <= 0 || block.closest("nav, header, footer, aside, [aria-hidden=true]")) continue;
    // Count a list item or quote once, through the paragraphs inside it.
    if (!/^H[1-4]$/.test(block.tagName) && block.querySelector("p, li, pre, blockquote, td, dd, figcaption")) continue;
    const text = block.innerText.replace(/\\s+/g, " ").trim();
    if (/^H[1-4]$/.test(block.tagName)) {
      if (current.words || current.text) sections.push(current);
      current = { heading: sensitive ? "" : text.slice(0, 300), words: 0, area: 0, text: "" };
      continue;
    }
    const visible = Math.max(0, Math.min(box.bottom, height) - Math.max(box.top, 0)) / box.height;
    const words = (text.match(/[\\p{L}\\p{N}][\\p{L}\\p{N}'’\\-.]*/gu) || []).length;
    current.words += Math.round(words * visible);
    if (!sensitive && current.text.length < ${MAX_EXCERPT} && visible > 0.5) current.text += (current.text ? " " : "") + text.slice(0, ${MAX_EXCERPT});
  }
  if (current.words || current.text) sections.push(current);
  return sections.map(section => ({ heading: section.heading, words: section.words, visibleFraction: 1, text: section.text.slice(0, ${MAX_EXCERPT}) }));
})()`;

export function readableWebUrl(input: string): string | null {
  let url: URL;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (/^(localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)$/i.test(url.hostname)) return null;
  url.hash = "";
  return url.href;
}

export class WebReadingTracker {
  private readonly visits = new Map<string, Visit>();
  private readonly probing = new Set<number>();
  private lastTick: number;
  private lastFlush: number;
  private readonly timer: ReturnType<typeof setInterval> | null;

  constructor(private readonly options: {
    targets: () => WebReadingTarget[];
    /** Seconds since the last keyboard or mouse input anywhere. */
    idleSeconds: () => number;
    send?: (visit: { shellUrl: string; chrome: WebContents; method: "POST" | "DELETE"; body: unknown }) => Promise<number>;
    log?: (message: string) => void;
    now?: () => number;
    /** Tests drive tick() themselves. */
    timer?: boolean;
  }) {
    this.lastTick = this.lastFlush = this.now();
    this.timer = options.timer === false ? null : setInterval(() => { void this.tick(); }, WEB_READING_TICK_MS);
    this.timer?.unref?.();
  }

  private now() { return this.options.now?.() ?? Date.now(); }

  async tick(): Promise<void> {
    const now = this.now();
    const elapsed = Math.min(2 * WEB_READING_TICK_MS, Math.max(0, now - this.lastTick));
    this.lastTick = now;
    let targets: WebReadingTarget[] = [];
    try { targets = this.options.idleSeconds() * 1000 <= 60_000 ? this.options.targets() : []; } catch { targets = []; }
    await Promise.all(targets.map(target => this.credit(target, elapsed, now)));
    if (now - this.lastFlush >= WEB_READING_FLUSH_MS) await this.flush();
  }

  private async credit(target: WebReadingTarget, elapsed: number, now: number): Promise<void> {
    const url = readableWebUrl(target.url);
    if (!url || target.page.isDestroyed() || elapsed <= 0 || this.probing.has(target.page.id)) return;
    this.probing.add(target.page.id);
    let probe: ProbeSection[] = [];
    try {
      const result = await Promise.race([
        target.page.executeJavaScriptInIsolatedWorld(READING_WORLD, [{ code: WEB_READING_PROBE }]),
        new Promise(resolve => setTimeout(resolve, 3_000, null)),
      ]);
      if (Array.isArray(result)) probe = result.filter(isProbeSection).slice(0, MAX_SECTIONS);
    } catch { /* Navigating or crashed pages simply earn no time. */ }
    finally { this.probing.delete(target.page.id); }
    // The page may have navigated while the probe ran; credit only the URL it measured.
    if (target.page.isDestroyed() || readableWebUrl(target.page.getURL()) !== url) return;
    const visit = this.visits.get(url) ?? {
      url, title: target.title, chrome: target.chrome, shellUrl: target.shellUrl,
      totalMs: 0, reported: false, sections: new Map(), lastSeen: now,
    };
    visit.title = target.title || visit.title;
    visit.chrome = target.chrome;
    visit.shellUrl = target.shellUrl;
    visit.lastSeen = now;
    visit.totalMs += elapsed;
    const totalWords = probe.reduce((sum, section) => sum + section.words, 0);
    const shares = probe.length ? probe : [{ heading: "", words: 0, visibleFraction: 1, text: "" }];
    for (const section of shares) {
      const ms = totalWords > 0 ? (elapsed * section.words) / totalWords : elapsed / shares.length;
      if (ms <= 0) continue;
      const key = section.heading.toLowerCase();
      const state = visit.sections.get(key) ?? { heading: section.heading, words: 0, ms: 0, excerpt: "" };
      state.ms += ms;
      state.words = Math.max(state.words, section.words);
      if (section.text && state.excerpt.length < MAX_EXCERPT && !state.excerpt.includes(section.text.slice(0, 80))) {
        state.excerpt = `${state.excerpt} ${section.text}`.trim().slice(0, MAX_EXCERPT);
      }
      visit.sections.set(key, state);
    }
    this.visits.set(url, visit);
  }

  /** Sends what has been gathered; short glances stay in memory until they add up or expire. */
  async flush(): Promise<void> {
    const now = this.now();
    this.lastFlush = now;
    for (const visit of [...this.visits.values()]) {
      const stale = now - visit.lastSeen > 10 * 60_000;
      if (!visit.reported && visit.totalMs < WEB_READING_MIN_REPORT_MS) {
        if (stale) this.visits.delete(visit.url);
        continue;
      }
      const sections = [...visit.sections.entries()]
        .map(([key, state]) => ({ key, heading: state.heading, words: state.words, ms: Math.round(state.ms), excerpt: state.excerpt }))
        .filter(section => section.ms >= 1);
      visit.sections.clear();
      if (stale) this.visits.delete(visit.url);
      if (!sections.length) continue;
      visit.reported = true;
      try {
        await this.send(visit, "POST", { kind: "web", source: visit.url, title: visit.title, sections });
      } catch (error) {
        this.options.log?.(`web reading not saved: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Clearing browser history clears reading time for those pages too. */
  async forget(chrome: WebContents, shellUrl: string, url: string | null): Promise<void> {
    if (url === null) this.visits.clear();
    else for (const key of [...this.visits.keys()]) if (key === readableWebUrl(url)) this.visits.delete(key);
    try {
      await this.send({ chrome, shellUrl }, "DELETE", url === null ? { kind: "web" } : { kind: "web", source: url });
    } catch (error) {
      this.options.log?.(`web reading not cleared: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  dispose(): void { if (this.timer) clearInterval(this.timer); }

  private async send(visit: { chrome: WebContents; shellUrl: string }, method: "POST" | "DELETE", body: unknown): Promise<void> {
    if (this.options.send) {
      const status = await this.options.send({ shellUrl: visit.shellUrl, chrome: visit.chrome, method, body });
      if (status >= 400) throw new Error(`status ${status}`);
      return;
    }
    const target = new URL("/api/reading-dwell", visit.shellUrl);
    if (target.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) throw new Error("Invalid dashboard origin.");
    if (visit.chrome.isDestroyed()) throw new Error("The Breadboard page closed.");
    const cookies = await visit.chrome.session.cookies.get({ url: target.href });
    const response = await fetch(target, {
      method, body: JSON.stringify(body), cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "Content-Type": "application/json", Cookie: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; ") },
    });
    if (response.status >= 400) throw new Error(`status ${response.status}`);
  }
}

function isProbeSection(value: unknown): value is ProbeSection {
  if (!value || typeof value !== "object") return false;
  const section = value as Record<string, unknown>;
  return typeof section.heading === "string" && typeof section.text === "string" &&
    typeof section.words === "number" && Number.isFinite(section.words) && section.words >= 0 && section.words < 1_000_000 &&
    typeof section.visibleFraction === "number";
}
