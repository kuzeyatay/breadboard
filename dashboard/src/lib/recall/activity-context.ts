// Short-term memory in a turn: what the user had on screen in the last hours.
//
// A compact timeline (window titles with times, and the hourly digests when
// the background model wrote them) plus the on-screen text that matches the
// request. When the request points at something without naming it ("explain
// this", "what I was just reading"), the most recent thing read stands in.
// See activity-memory.ts for how the segments are made and when they move
// to long-term memory.

import type Database from "better-sqlite3";
import db from "../db.ts";
import {
  screenMemoryForTurn,
  clock,
  recentActivityDigests,
  recentActivitySegments,
  searchActivitySegments,
  SHORT_TERM_HOURS,
  syncActivityMemory,
  type ActivitySegment,
} from "./activity-memory.ts";
import { excerpt, historySearchTerms } from "../conversations/history-passage.ts";
import { screenPassage } from "./screen-passage.ts";
import type { PersonalQuery } from "../personal-context/resolve.ts";
import { isSensitiveMemoryText } from "../conversations/memory.ts";
import { closeActivityMatch, SCREEN_EVIDENCE, screenIntent, subjectWords } from "../conversations/study-focus.ts";

const TIMELINE_LINES = 14;
const PASSAGES = 3;
const PASSAGE_CHARACTERS = 2_000;
/** Matching text is searched this far back (raw short-term text is kept up to ~2 days). */
const SEARCH_HOURS = 48;

const GENERIC = new Set("explain tell show give help understand find mean means work works make use about again please reading looking screen page video window".split(" "));
// Time and activity words describe the search, not its subject. A named
// subject can be answered from the matching windows alone. Keep the
// timeline for durations, sequences and general "what was I doing?" turns.
const ACTIVITY = new Set(("see saw read viewing viewed using used opened open working doing studying study " +
  "watch watching watched visit visited activity recent recently screenpipe left leave look looked today yesterday " +
  "morning afternoon evening night hour hours minutes day days week windows tabs tab").split(" "));

const sql = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ");

function minutes(segment: ActivitySegment): number {
  return Math.max(0, (Date.parse(segment.endedAt.replace(" ", "T") + "Z") - Date.parse(segment.startedAt.replace(" ", "T") + "Z")) / 60_000);
}

/** Consecutive segments of one window, merged into one timeline line. */
function timeline(segments: ActivitySegment[]): string[] {
  const merged: Array<{ from: string; to: string; app: string; window: string; minutes: number }> = [];
  for (const segment of segments) {
    const last = merged.at(-1);
    if (last && last.window === segment.window && last.app === segment.app) {
      last.to = segment.endedAt;
      last.minutes += minutes(segment);
      continue;
    }
    merged.push({ from: segment.startedAt, to: segment.endedAt, app: segment.app, window: segment.window, minutes: minutes(segment) });
  }
  // The longest stretches and the latest ones say the most.
  const kept = merged.length <= TIMELINE_LINES ? merged : [
    ...merged.slice(0, -4).sort((a, b) => b.minutes - a.minutes).slice(0, TIMELINE_LINES - 4),
    ...merged.slice(-4),
  ].sort((a, b) => a.from.localeCompare(b.from));
  return kept.map((entry) => `- ${clock(entry.from)}–${clock(entry.to)} ${entry.app} — ${entry.window.slice(0, 120)}`);
}

/** Share of the smaller text's words that the other text also has. */
function overlap(left: string, right: string): number {
  const words = (text: string) => new Set(text.toLowerCase().split(/\W+/).filter((word) => word.length > 3));
  const a = words(left);
  const b = words(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

export interface ActivityContextInput extends PersonalQuery {
  now?: Date;
  /** An attachment or highlight already supplies what "this" refers to. */
  suppliedSubject?: boolean;
  hasConversation?: boolean;
}

/** The turn's short-term memory block, or "" when Recall may not be read or holds nothing recent. */
export function recentActivityContext(input: ActivityContextInput, database: Database.Database = db): string {
  try {
    const intent = screenIntent(input);
    if (intent === "none" || !screenMemoryForTurn(input, database) || isSensitiveMemoryText(input.query)) return "";
    const activityRequest = intent === "activity";
    const pointing = intent === "pointing";
    const wanted = subjectWords(input.query);
    const terms = historySearchTerms(input.query).filter(term => !GENERIC.has(term) && !(activityRequest && ACTIVITY.has(term)));
    const targeted = activityRequest && terms.length >= 2 &&
      !/\b(?:timeline|overview|summari[sz]e|everything|throughout|how long|how much time|time spent|before|after|between|which windows|what else)\b/i.test(input.query);
    if (!activityRequest && !pointing && !terms.length) return "";
    syncActivityMemory(input.userId, { database });
    const now = input.now ?? new Date();
    const matched = pointing ? [] : searchActivitySegments(input.userId, terms, database, PASSAGES + 4,
      sql(new Date(now.getTime() - SEARCH_HOURS * 3_600_000)), sql(now))
      .filter((segment) => segment.text.length > (targeted ? 0 : 80));
    // The same panel text can sit under several windows (a side panel shown
    // next to whichever tab is open); show it once.
    const passages: Array<ActivitySegment & { shown: string }> = [];
    for (const segment of matched) {
      if (passages.length >= (activityRequest ? PASSAGES : 1)) break;
      const shown = activityRequest && !targeted
        ? excerpt(segment.text, terms, PASSAGE_CHARACTERS)
        : screenPassage(segment.text, terms, targeted ? 1_000 : 600);
      if (!activityRequest && !closeActivityMatch(wanted, shown)) continue;
      if (passages.some((other) => overlap(other.shown, shown) > 0.5)) continue;
      passages.push({ ...segment, shown });
    }
    // Load the full timeline and hourly summaries only for questions about
    // activity. A topical match needs only the matching windows and their times.
    const overview = activityRequest && !targeted;
    const recent = overview || pointing
      ? recentActivitySegments(input.userId, database, SHORT_TERM_HOURS, now) : [];
    if (!passages.length && (pointing || overview)) {
      const latest = [...recent].reverse().find((segment) => segment.text.length > 80);
      if (latest) passages.push({ ...latest, shown: excerpt(latest.text, terms, PASSAGE_CHARACTERS) });
    }
    if (!passages.length && !(activityRequest && recent.length)) return "";
    const digests = overview ? recentActivityDigests(input.userId, database,
      sql(new Date(now.getTime() - SHORT_TERM_HOURS * 3_600_000)).slice(0, 13) + ":00:00", sql(now)) : [];
    return [
      "# recent_activity",
      SCREEN_EVIDENCE,
      overview && recent.length ? ["## Timeline", ...timeline(recent)].join("\n") : "",
      digests.length ? ["## What they were doing", ...digests.flatMap((digest) => digest.summary.split("\n"))].join("\n") : "",
      ...passages.map((segment) =>
        `## On screen ${clock(segment.startedAt)}–${clock(segment.endedAt)}${segment.startedAt.slice(0, 10) !== sql(now).slice(0, 10) ? ` (${segment.startedAt.slice(0, 10)})` : ""}: ${segment.app} — ${segment.window}\n${segment.shown}`),
    ].filter(Boolean).join("\n\n");
  } catch (error) {
    console.warn("[activity-context] skipped", error instanceof Error ? error.message : String(error));
    return "";
  }
}
