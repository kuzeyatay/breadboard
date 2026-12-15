import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type { RecommendationEvidence } from "../recommendations/types.ts";
import { evidenceConnections } from "../recommendations/connections.ts";
import type { ScoutCandidate, Signal } from "./engine.ts";

/** Calendar context that can change a decision without asking the owner to start or fill a block. */
export function canStartInitiative(item: RecommendationEvidence): boolean {
  const event = item.calendar;
  if (!event) return true;
  if (event.kind === "gap" || event.status === "recently-ended") return false;
  return event.status !== "ongoing" || Boolean(event.allDay);
}

/** Revisit an edited task or changed appointment even when its provider ID
 * is stable. Preserve the older record as context when only its partner is new.
 * The caller has already enforced source permissions on every row. */
export function initiativeSignals(evidence: readonly RecommendationEvidence[]): Signal[] {
  const rows = evidence.filter(row => canStartInitiative(row) && row.source !== "connection");
  const signals = new Map<string, Signal>();
  for (const row of rows) {
    const event = row.calendar;
    const schedule = event && !row.summary.includes(event.start)
      ? [event.start, "to", event.end, event.allDay && "(all day)", event.blocksTime === false && "(marked free)", event.location].filter(Boolean).join(" ")
      : "";
    const summary = [schedule, row.summary].filter(Boolean).join(". ");
    const mutable = ["task","chat","calendar","recall","hook","memory"].includes(row.source);
    const revision = mutable && event?.kind !== "overlap"
      ? "@" + createHash("sha256").update(JSON.stringify([row.title,summary,event])).digest("hex").slice(0,16) : "";
    signals.set(row.id, {
      id: row.source + ":" + row.id + revision, source: row.source, title: row.title, summary,
      timestamp: row.timestamp,
      ...(event?.kind === "overlap" ? { check: { kind: "overlap" as const, at: event.start } } : {}),
    });
  }
  for (const { sourceIds } of evidenceConnections(rows)) {
    for (const id of sourceIds) {
      const current = signals.get(id)!;
      const related = sourceIds.filter(other => other !== id).map(other => signals.get(other)!.id);
      current.relatedIds = [...new Set([...(current.relatedIds ?? []), ...related])].slice(0, 3);
    }
  }
  return [...signals.values()];
}

interface RoutineResult {
  id: number;
  title: string;
  prompt: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export function routineFailureSignal(routine: RoutineResult, now: number): Signal | null {
  if (routine.lastStatus !== "failed" || !routine.lastRunAt) return null;
  const age = now - Date.parse(routine.lastRunAt);
  if (!Number.isFinite(age) || age < 0 || age > 3 * 86_400_000) return null;
  return {
    id: `routine:${routine.id}@${routine.lastRunAt}`,
    source: "routine",
    title: `Scheduled task failed: ${routine.title.slice(0, 100)}`,
    summary: [routine.prompt.replace(/\s+/g, " ").slice(0, 300), routine.lastError?.slice(0, 160)].filter(Boolean).join(" "),
    timestamp: routine.lastRunAt,
    check: { kind: "failed-routine", at: routine.lastRunAt },
  };
}

/** Reserve research time for a verified collision or an unsuccessful requested
 * check. The researcher still checks recovery, prior notices and the underlying
 * source, and the delivery gate still assesses the actual finding. */
export function timelyResearchLead(signal: Signal, now: number): { candidate: ScoutCandidate; expiresAt: number } | null {
  if (!signal.check) return null;
  const conflict = signal.check.kind === "overlap";
  const observed = Date.parse(signal.check.at);
  if (!conflict && observed > now) return null;
  const expiresAt = conflict ? observed : observed + 3 * 86_400_000;
  if (!Number.isFinite(expiresAt) || expiresAt <= now || (conflict && expiresAt - now > 86_400_000)) return null;
  const key = "timed-check-" + createHash("sha256").update(signal.id).digest("hex").slice(0, 24);
  return { expiresAt, candidate: {
    key, title: signal.title, category: conflict ? "calendar" : "routines", kind: "utility",
    priority: conflict ? 10 : 9, situation: signal.summary, sourceQuote: signal.summary,
    goal: conflict ? "Give the owner time to choose between their plans." : "Keep the owner’s requested check covered.",
    question: conflict
      ? "Do both commitments still overlap? Check whether the owner received a notice naming the clash itself or already chose what to do. Separate reminders only name each event. Give the two names and the conflicting time, without guessing attendance. Offer one workable next step."
      : "Did the requested check recover, or did the owner already get a failure notice? Check the source if possible. If it is still unchecked, the unreported failure itself is worth telling. Name the task, what could not be verified and what can be done next.",
  } };
}

/** Choose timely tasks before applying the scout's four-slot limit. Automatic
 * run records have their own outcome feed. An old open checkbox alone says
 * nothing about whether an overdue obligation is still outstanding. */
export function initiativeTaskEvidence(database: Database.Database, userId: number, localDate: string): RecommendationEvidence[] {
  const rows = database.prepare(`SELECT t.id, t.title, t.description, t.due_date, p.name
    FROM plan_tasks t JOIN plan_projects p ON p.id = t.project_id AND p.user_id = t.user_id
    WHERE t.user_id = @userId AND p.archived = 0 AND t.completed_at IS NULL
      AND (t.due_date BETWEEN @localDate AND date(@localDate, '+7 days')
        OR (t.source IN ('manual', 'assistant') AND date(t.updated_at, 'localtime') BETWEEN date(@localDate, '-7 days') AND @localDate
          AND (t.due_date IS NULL OR t.due_date < @localDate)))
      AND (date(t.updated_at, 'localtime') >= date(@localDate, '-7 days') OR NOT EXISTS (
        SELECT 1 FROM plan_tasks sibling
        WHERE sibling.user_id = t.user_id AND sibling.project_id = t.project_id
          AND sibling.title = t.title AND sibling.source = t.source
          AND date(sibling.created_at) = date(t.created_at) AND sibling.due_date <> t.due_date
          AND sibling.due_date BETWEEN date(t.due_date, '-35 days') AND date(t.due_date, '+35 days')
      ))
    ORDER BY CASE WHEN t.due_date BETWEEN @localDate AND date(@localDate, '+7 days') THEN 0 ELSE 1 END,
      CASE WHEN t.due_date >= @localDate THEN t.due_date END, t.updated_at DESC, t.id
    LIMIT 4`).all({ userId, localDate }) as Array<{
      id: number; title: string; description: string | null; due_date: string | null; name: string;
    }>;
  return rows.map(row => ({
    id: `task:${row.id}`, source: "task", title: row.title,
    summary: [`Project: ${row.name}.`, row.due_date && `Scheduled due date: ${row.due_date}.`,
      row.description, "Open in Plan. Completion outside Breadboard is unknown."].filter(Boolean).join(" "),
  }));
}
