// Where the owner's work lives, learned from what they actually use.
//
// Nobody tells Breadboard that coursework sits in a learning portal, tickets in
// an issue tracker or invoices in a client portal; they just spend their days
// there. Screen time already records each site and app in the foreground, with
// the page title, so the sites and apps someone returns to on many days, and
// what the pages were, say what their work is and where its deadlines live.
// That is what lets the morning brief and the research turns go and look
// (most of these are sites they are signed in to in Breadboard's own browser)
// instead of waiting to be told.
//
// Pure, so it is tested alone; reading the files lives in ./runtime.ts.

import { usageCategory, type ActivityCategory, type UsageSlice } from "../screen-time/model.ts";
import { morningHours } from "./gate.ts";

export const PLACES_LOOKBACK_DAYS = 21;
/** A place seen on fewer days than this is a visit, not where work lives. */
export const PLACE_MIN_DAYS = 2;
/** Less time than this in the whole window is passing through. */
export const PLACE_MIN_MS = 10 * 60_000;

export interface WorkPlace {
  /** A website's domain, or a desktop app's name. */
  name: string;
  kind: "website" | "app";
  /** Where to open it: the site's origin, when one was seen. */
  url: string | null;
  category: ActivityCategory;
  minutes: number;
  daysSeen: number;
  lastSeenAt: number;
  /** Distinct recent page or window titles, newest first. */
  titles: string[];
}

/** Breadboard's own pages, search pages and the shell say nothing about the work. */
const NOT_A_PLACE =
  /^(?:breadboard|windows terminal|terminal|file explorer|explorer|taskmgr|task manager|snippingtool|searchhost|shellexperiencehost|lockapp|applicationframehost|electron|photos|settings|systemsettings)$/i;
const SEARCH_DOMAIN = /^(?:www\.)?(?:google|bing|duckduckgo)\.[a-z.]+$/i;
/**
 * A desktop browser is a window onto every site at once, so as one "place" it
 * is noise; the sites inside Breadboard's own browser are counted one by one.
 */
const BROWSER_APP = /^(?:chrome|google chrome|msedge|microsoft edge|firefox|mozilla firefox|brave|opera|vivaldi|safari|arc|zen)$/i;
/** Feeds people scroll to rest: never where an obligation is waiting. */
const FEED_DOMAIN =
  /^(?:x\.com|twitter\.com|snapchat\.com|instagram\.com|facebook\.com|tiktok\.com|reddit\.com|youtube\.com|netflix\.com|twitch\.tv|9gag\.com|pinterest\.com)$/i;

function dayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * The places someone keeps returning to, best first. Entertainment is left
 * out: it is where they rest, not where their obligations are.
 */
export function summarizePlaces(
  slices: readonly UsageSlice[],
  options: { now: number; limit?: number },
): WorkPlace[] {
  const places = new Map<string, {
    place: WorkPlace;
    days: Set<string>;
    titles: Map<string, number>;
  }>();
  const since = options.now - PLACES_LOOKBACK_DAYS * 86_400_000;
  for (const slice of slices) {
    if (slice.end < since || slice.start > options.now) continue;
    const website = slice.kind === "website" && Boolean(slice.domain);
    if (!website && slice.kind !== "app") continue;
    const name = website ? String(slice.domain).toLowerCase().replace(/^www\./, "") : slice.app.trim();
    if (!name || NOT_A_PLACE.test(name)) continue;
    if (website ? SEARCH_DOMAIN.test(name) || FEED_DOMAIN.test(name) : BROWSER_APP.test(name)) continue;
    const category = usageCategory(slice);
    if (category === "entertainment") continue;
    const key = `${website ? "w" : "a"}:${name.toLowerCase()}`;
    let entry = places.get(key);
    if (!entry) {
      entry = {
        place: {
          name,
          kind: website ? "website" : "app",
          url: null,
          category,
          minutes: 0,
          daysSeen: 0,
          lastSeenAt: 0,
          titles: [],
        },
        days: new Set(),
        titles: new Map(),
      };
      places.set(key, entry);
    }
    entry.place.minutes += (slice.end - slice.start) / 60_000;
    entry.days.add(dayKey(slice.start));
    if (slice.end > entry.place.lastSeenAt) {
      entry.place.lastSeenAt = slice.end;
      entry.place.url = originOf(slice.url) ?? entry.place.url;
    }
    const title = slice.title.replace(/\s+/g, " ").trim();
    if (title) entry.titles.set(title, Math.max(entry.titles.get(title) ?? 0, slice.end));
  }
  return [...places.values()]
    .map(({ place, days, titles }) => ({
      ...place,
      minutes: Math.round(place.minutes),
      // The window can touch one more calendar day than it is long.
      daysSeen: Math.min(days.size, PLACES_LOOKBACK_DAYS),
      titles: [...titles.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([title]) => title.slice(0, 120))
        .slice(0, 6),
    }))
    .filter((place) => place.daysSeen >= PLACE_MIN_DAYS && place.minutes * 60_000 >= PLACE_MIN_MS)
    // Coming back day after day says more than one long afternoon.
    .sort((left, right) =>
      right.daysSeen * Math.log2(2 + right.minutes) - left.daysSeen * Math.log2(2 + left.minutes))
    .slice(0, options.limit ?? 14);
}

/** The places as text for the models. */
export function renderPlaces(places: readonly WorkPlace[], now: number): string {
  if (!places.length) return "";
  const ago = (at: number) => {
    const days = Math.floor((now - at) / 86_400_000);
    return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  };
  return places.map((place) => [
    `- ${place.name}${place.url ? ` (${place.url})` : ""}, ${place.kind}, ${place.category}: `,
    `${place.daysSeen} days of the last ${PLACES_LOOKBACK_DAYS}, ${place.minutes} min, last ${ago(place.lastSeenAt)}.`,
    place.titles.length ? ` Pages: ${place.titles.map((title) => `"${title}"`).join("; ")}` : "",
  ].join("")).join("\n");
}

// ------------------------------------------------------------ daily rhythm

export const RHYTHM_MIN_DAYS = 3;
const RECENT_MORNINGS = 7;
const NIGHT_BREAK = 3 * 60 * 60_000;
const MIN_ACTIVE_MS = 2 * 60_000;
const ACTIVE_WINDOW = 10 * 60_000;

export interface DailyRhythm {
  /** Local clock time of the median of recent confirmed starts. */
  typicalStartMinutes: number | null;
  daysObserved: number;
  firstSeenTodayAt: number | null;
}

/** A real message or sustained foreground activity after a long break.
 * A screen waking up, a background turn or working past midnight cannot
 * by itself trigger a quiet-hours interruption. Only times are needed. */
export function dailyRhythm(
  slices: readonly Pick<UsageSlice, "start" | "end">[],
  options: { now: number; days?: number; ownerActivity?: readonly number[] },
): DailyRhythm {
  const since = options.now - (options.days ?? PLACES_LOOKBACK_DAYS) * 86_400_000;
  const events = [
    ...slices.filter(s => s.end > s.start).map(s => ({ start: s.start, end: Math.min(options.now, s.end), typed: false })),
    ...(options.ownerActivity ?? []).map(at => ({ start: at, end: at, typed: true })),
  ].filter(e => e.start >= since && e.start <= options.now).sort((a, b) => a.start - b.start);
  const first = new Map<string, number>();
  let lastEnd = -Infinity;
  let rested = false;
  let active: { start: number; end: number }[] = [];
  let duration = 0;
  for (const event of events) {
    const { start, end, typed } = event;
    if (start - lastEnd >= NIGHT_BREAK) {
      rested = morningHours(new Date(start));
      active = [];
      duration = 0;
    }
    const from = Math.max(start, lastEnd);
    lastEnd = Math.max(end, lastEnd);
    if (!rested || !morningHours(new Date(start))) continue;
    const day = dayKey(start);
    if (first.has(day)) continue;
    // Ignore duplicate monitor samples and expire short, isolated glances.
    while (active.length && active[0].end <= end - ACTIVE_WINDOW) {
      const oldest = active.shift()!;
      duration -= oldest.end - oldest.start;
    }
    if (active.length && active[0].start < end - ACTIVE_WINDOW) {
      duration -= end - ACTIVE_WINDOW - active[0].start;
      active[0].start = end - ACTIVE_WINDOW;
    }
    if (end > from) {
      active.push({ start: from, end });
      duration += end - from;
    }
    if (typed || duration >= MIN_ACTIVE_MS) {
      first.set(day, active[0]?.start ?? start);
      rested = false;
    }
  }

  const today = dayKey(options.now);
  const firstSeenTodayAt = first.get(today) ?? null;
  first.delete(today);
  const starts = [...first.values()].slice(-RECENT_MORNINGS).map(at => {
    const date = new Date(at);
    return date.getHours() * 60 + date.getMinutes();
  }).sort((a, b) => a - b);
  const middle = Math.floor(starts.length / 2);
  const typicalStartMinutes = starts.length < RHYTHM_MIN_DAYS ? null
    : starts.length % 2 ? starts[middle] : Math.round((starts[middle - 1] + starts[middle]) / 2);
  return { typicalStartMinutes, daysObserved: starts.length, firstSeenTodayAt };
}

export function clockTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
