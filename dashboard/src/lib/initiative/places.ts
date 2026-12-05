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

/** A day starts at 04:00: a session at 1am belongs to the night before. */
export const DAY_START_HOUR = 4;
/** Fewer mornings than this say nothing about when someone usually starts. */
export const RHYTHM_MIN_DAYS = 3;

export interface DailyRhythm {
  /** Median minute of the day they first opened Breadboard, or null. */
  typicalStartMinutes: number | null;
  /** How many mornings that median is drawn from. */
  daysObserved: number;
  /** When they first opened Breadboard today, or null if not yet. */
  firstSeenTodayAt: number | null;
}

function dayOf(at: number): string {
  // Shift by the day's start so 01:30 counts as the previous day.
  return dayKey(at - DAY_START_HOUR * 3_600_000);
}

function minuteOfDay(at: number): number {
  const date = new Date(at);
  return date.getHours() * 60 + date.getMinutes();
}

/**
 * When their day starts, learned from the first time they open Breadboard
 * each day. Nobody has to say "I get up at nine": the mornings say it.
 */
export function dailyRhythm(
  slices: readonly UsageSlice[],
  options: { now: number; days?: number },
): DailyRhythm {
  const since = options.now - (options.days ?? PLACES_LOOKBACK_DAYS) * 86_400_000;
  const first = new Map<string, number>();
  for (const slice of slices) {
    if (slice.app.trim().toLowerCase() !== "breadboard") continue;
    if (slice.start < since || slice.start > options.now) continue;
    const day = dayOf(slice.start);
    const seen = first.get(day);
    if (seen === undefined || slice.start < seen) first.set(day, slice.start);
  }
  const today = dayOf(options.now);
  const firstSeenTodayAt = first.get(today) ?? null;
  // Minutes after the day's start, so a 00:30 start sorts after 23:00.
  const offset = DAY_START_HOUR * 60;
  const starts = [...first.entries()]
    .filter(([day]) => day !== today)
    .map(([, at]) => (minuteOfDay(at) - offset + 1_440) % 1_440)
    .sort((left, right) => left - right);
  if (starts.length < RHYTHM_MIN_DAYS) {
    return { typicalStartMinutes: null, daysObserved: starts.length, firstSeenTodayAt };
  }
  const middle = Math.floor(starts.length / 2);
  const median = starts.length % 2 ? starts[middle] : Math.round((starts[middle - 1] + starts[middle]) / 2);
  return {
    typicalStartMinutes: (median + offset) % 1_440,
    daysObserved: starts.length,
    firstSeenTodayAt,
  };
}

export function clockTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
