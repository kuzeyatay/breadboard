import type { AssistantReasoningEffort } from "../assistant-reasoning.ts";
import type { ScheduledChatConversationPolicy } from "./conversation-policy.ts";

// Shared scheduled-chat types. Kept free of the SQLite store so client
// components can import the shape the API returns without pulling better-sqlite3
// into the browser bundle.

export type ScheduledChatSurface = "dashboard_terminal" | "garden_chat";
export type ScheduledChatRunStatus = "ok" | "failed";

/** The shape the API and the UI exchange. */
export interface ScheduledChatJob {
  id: number;
  title: string;
  prompt: string;
  cron: string;
  cronDescription: string;
  surface: ScheduledChatSurface;
  gardenSlug: string | null;
  promptSlug: string | null;
  model: string;
  reasoningEffort: AssistantReasoningEffort;
  /** When this firing is allowed to become a visible conversation. */
  conversationPolicy: ScheduledChatConversationPolicy;
  /** Runs once at nextRunAt, then disarms itself. */
  oneShot: boolean;
  enabled: boolean;
  /** ISO timestamp; null while the schedule is paused. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: ScheduledChatRunStatus | null;
  lastError: string | null;
  lastConversationId: string | null;
  runCount: number;
  createdAt: string;
  /**
   * Whether a firing of this schedule is in flight right now.
   *
   * Read from the execution lease rather than tracked separately, so it cannot
   * disagree with the thing that actually decides whether the job may fire
   * again — and so a process that dies mid-run stops claiming to be running
   * once its lease lapses.
   */
  running: boolean;
}

/**
 * Small, durable subset of a schedule attached to the assistant confirmation
 * that created it. Keeping this separate from the live job means an old chat
 * can still explain what it scheduled even after that job has been edited or
 * deleted.
 */
export interface ScheduledChatReceipt {
  id: number;
  title: string;
  cronDescription: string;
  oneShot: boolean;
  nextRunAt: string | null;
  /** Several one-shot rows created by one calendar-reminder request. */
  batchCount?: number;
}

export function normalizeScheduledChatReceipt(
  value: unknown,
): ScheduledChatReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const receipt = value as Record<string, unknown>;
  const id = Number(receipt.id);
  const title = typeof receipt.title === "string" ? receipt.title.trim() : "";
  const cronDescription = typeof receipt.cronDescription === "string"
    ? receipt.cronDescription.trim()
    : "";
  const nextRunAt = receipt.nextRunAt === null
    ? null
    : typeof receipt.nextRunAt === "string" &&
        Number.isFinite(Date.parse(receipt.nextRunAt))
      ? receipt.nextRunAt
      : undefined;
  const batchCount = receipt.batchCount === undefined
    ? undefined
    : Number(receipt.batchCount);
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !title ||
    !cronDescription ||
    typeof receipt.oneShot !== "boolean" ||
    nextRunAt === undefined ||
    (batchCount !== undefined &&
      (!Number.isSafeInteger(batchCount) || batchCount <= 0 || batchCount > 100))
  ) {
    return null;
  }
  return {
    id,
    title: title.slice(0, 200),
    cronDescription: cronDescription.slice(0, 200),
    oneShot: receipt.oneShot,
    nextRunAt,
    ...(batchCount === undefined ? {} : { batchCount }),
  };
}

export function scheduledChatReceiptFromJob(
  job: Pick<
    ScheduledChatJob,
    "id" | "title" | "cronDescription" | "oneShot" | "nextRunAt"
  >,
): ScheduledChatReceipt {
  return {
    id: job.id,
    title: job.title,
    cronDescription: job.cronDescription,
    oneShot: job.oneShot,
    nextRunAt: job.nextRunAt,
  };
}

/** One concise line above the richer receipt card in the transcript. */
export function scheduledChatConfirmationText(
  receipt: ScheduledChatReceipt,
): string {
  if (receipt.batchCount && receipt.nextRunAt) {
    const firstRun = new Date(receipt.nextRunAt);
    if (!Number.isNaN(firstRun.getTime())) {
      return `Scheduled ${receipt.title}. The first reminder is ${firstRun.toLocaleString([], {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })}.`;
    }
    return `Scheduled ${receipt.title}.`;
  }
  if (receipt.oneShot && receipt.nextRunAt) {
    const runAt = new Date(receipt.nextRunAt);
    if (!Number.isNaN(runAt.getTime())) {
      return `Scheduled “${receipt.title}” for ${runAt.toLocaleString([], {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })}.`;
    }
  }
  return `Scheduled “${receipt.title}” (${receipt.cronDescription}).`;
}

/** A routine can be phrased as an action. Leave questions, event names
 * ("Call with Jo") and full calendar announcements as the person wrote them. */
export function reminderAction(title: string): string | null {
  const phrase = title.replace(/^phone away\b/i, "Put your phone away");
  if (/[?？]$|\bstarts at \d|^(?:call|review) (?:with|of)\b|^review (?:session|meeting)\b|^book club\b/i.test(phrase) ||
      !/^(?:watch|read|call|send|pick up|take|bring|start|finish|review|put|go|get|check|leave|pay|book|drink|pack|submit|return|water|feed|charge|write|email)\s/i.test(phrase)) return null;
  const action = phrase[0].toLowerCase() + phrase.slice(1);
  return /["“”]/u.test(action) ? action : action.replace(/\bmy\b/gi, "your");
}

export function reminderPlace(location?: string | null) {
  const place = location?.trim();
  if (!place) return "";
  if (/^(?:at|in|on|via)\s/i.test(place)) return " " + place;
  if (/^online$/i.test(place)) return " online";
  if (/^(?:zoom|teams|google meet|microsoft teams)\b/i.test(place)) return " on " + place;
  if (/^(?:room|hall|lab|building|lecture theatre|auditorium)\b/i.test(place)) return " in " + place;
  return " at " + place;
}

/**
 * The chat reminder and the phone fallback share one voice. Keep the saved
 * class prompt intact for duplicate detection and only tidy it for display.
 */
export function scheduledReminderSentence(prompt: string): string {
  const [headline, ...details] = prompt.trim().split(/\r?\n/);
  const clean = headline.replace(/\s+/g, " ").trim().replace(/^(?:remind me to |reminder:\s*)/i, "")
    .replace(/(starts at \d{2}:\d{2}) at (.+)$/i, (_, time, place) => time + reminderPlace(place));
  if (!clean) return "Your reminder is due now.";
  const action = reminderAction(clean);
  const sentence = action ? "Time to " + action : clean.charAt(0).toLocaleUpperCase() + clean.slice(1);
  return [sentence + (/[.!?。！？]$/u.test(sentence) ? "" : "."), ...details].join("\n");
}

export const scheduledReminderText = scheduledReminderSentence;

export function scheduleTargetLabel(
  job: Pick<ScheduledChatJob, "surface" | "gardenSlug">,
): string {
  return job.surface === "garden_chat" && job.gardenSlug
    ? `${job.gardenSlug} chat`
    : "Dashboard terminal";
}

export function scheduleConversationBehaviorLabel(
  job: Pick<
    ScheduledChatJob,
    "conversationPolicy" | "surface" | "gardenSlug"
  >,
): string {
  return job.conversationPolicy === "open_when_objective_met"
    ? `Checks until the objective is met, then opens one chat · ${scheduleTargetLabel(job)}`
    : `Opens a chat each run · ${scheduleTargetLabel(job)}`;
}
