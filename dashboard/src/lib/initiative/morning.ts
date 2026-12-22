import type Database from "better-sqlite3";
import type { AgentOccurrence } from "../calendar/agent-query.ts";
import { deadlineMarker } from "../recommendations/planning-context.ts";
import { localDay, morningHours, ownerChatSql } from "./gate.ts";

/** Calendar occurrence times are local wall-clock strings. Give the brief
 * today's remaining events directly, including useful preparation details. */
export function todayAgenda(events: readonly AgentOccurrence[], now: Date) {
  const date = localDay(now);
  const clock = date + "T" + [now.getHours(), now.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
  const seen = new Set<string>();
  return events.filter(event => event.start.slice(0, 10) <= date && event.end.slice(0, 16) > clock)
    .sort((a, b) => a.start.localeCompare(b.start))
    .flatMap(event => {
      const { title, start, end, location, description } = event;
      const id = JSON.stringify([title.trim().toLowerCase(), start, end, location?.trim()]);
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ title: title.slice(0, 180), calendar: event.calendar?.slice(0, 100), start, end, location: location?.slice(0, 160),
        allDay: !!event.allDay, deadlineMarker: deadlineMarker(title), edited: !!event.edited,
        detail: description?.replace(/\s+/gu, " ").trim().slice(0, 300) }];
    }).slice(0, 20);
}

/** Only timestamps. Apply the same privacy boundary as the recent-work context. */
export function ownerMorningActivity(db: Database.Database, userId: number, since: number): number[] {
  return db.prepare(`
    SELECT CAST(strftime('%s', m.created_at) AS INTEGER) * 1000
      FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id
      LEFT JOIN clusters g ON g.id = c.default_garden_id
     WHERE c.user_id = ? AND m.role = 'user' AND m.created_at >= datetime(?, 'unixepoch')
       AND c.temporary = 0 AND c.buzz_room_id IS NULL AND c.hook_id IS NULL AND c.scheduled_chat_job_id IS NULL
       AND (c.default_garden_id IS NULL OR (g.user_id = c.user_id AND COALESCE(g.memory_scope, '') <> 'garden_only'))
       AND ${ownerChatSql()}
  `).pluck().all(userId, Math.floor(since / 1_000)) as number[];
}

/** A dashboard heartbeat or a private chat can ask for a check, never
 * establish a wake time. The regular background pass remains the fallback. */
export function morningCheckThrottle() {
  const next = new Map<number, number>();
  return (userId: number, now: Date, done = false) => {
    if (!morningHours(now)) return false;
    if (done) {
      const tomorrow = new Date(now);
      tomorrow.setHours(24, 0, 0, 0);
      next.set(userId, tomorrow.getTime());
      return false;
    }
    if (now.getTime() < (next.get(userId) ?? 0)) return false;
    next.set(userId, now.getTime() + 60_000);
    return true;
  };
}

const due = morningCheckThrottle();

export function checkBriefAfterAttendance(userId: number, now: Date) {
  if (!due(userId, now)) return null;
  return async () => {
    try {
      const { checkMorningArrival } = await import("./tick.ts");
      if (await checkMorningArrival(userId, localDay(now))) due(userId, now, true);
    } catch {
      // The next attendance check or native tick can retry.
    }
  };
}
