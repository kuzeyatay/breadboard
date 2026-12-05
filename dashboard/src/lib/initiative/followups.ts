// What the agent can do with the follow-up ledger from inside a chat turn:
// start watching a subject, list what is watched, stop, record how the owner
// took something Breadboard told them, and go quiet when asked.
//
// "I'll keep an eye on that" is only true once `add` has succeeded, which is
// why this is a tool and not a sentence the model may simply say.

import { FEEDBACK_LABELS, type FeedbackLabel } from "./gate.ts";
import type { InitiativeStore } from "./store.ts";

export class FollowupError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FollowupError";
    this.code = code;
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function revisitAt(value: unknown, now: number): number | null {
  const raw = text(value);
  if (!raw) return null;
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T09:00:00` : raw);
  if (!Number.isFinite(parsed)) {
    throw new FollowupError("followup_invalid_date", "revisit_at is not a date I can read. Use YYYY-MM-DD.");
  }
  // A date already past means "as soon as there is a chance".
  return Math.max(parsed, now);
}

export function handleFollowup(
  store: InitiativeStore,
  userId: number,
  args: Record<string, unknown>,
  now: number = Date.now(),
): Record<string, unknown> {
  const action = text(args.action);

  if (action === "list") {
    return {
      watching: store.listItems(userId, "open").map((item) => ({
        key: item.key,
        title: item.title,
        kind: item.kind,
        question: item.question,
        revisitAt: item.revisitAt ? new Date(item.revisitAt).toISOString() : null,
      })),
      unpromptedMessages: store.settings(userId).mode,
    };
  }

  if (action === "inspect" || action === "correct" || action === "revisit") {
    const id = Number(args.finding_id);
    const finding = Number.isSafeInteger(id) ? store.finding(id) : null;
    if (!finding || finding.userId !== userId || finding.sentAt === null) {
      throw new FollowupError("followup_not_found", "That suggestion has not been delivered to this owner.");
    }
    if (action === "inspect") {
      return { findingId: id, claim: finding.claim, observedAt: new Date(finding.createdAt).toISOString(),
        evidence: finding.evidence, sources: finding.sourceUrls, unverified: finding.unverified, whyItMatters: finding.whyItMatters,
        offer: finding.offer, status: finding.status, ownerCorrection: store.fact(userId, finding.subjectKey) };
    }
    const correction = text(args.quote);
    const date = action === "revisit" ? revisitAt(args.revisit_at, now) : null;
    if (action === "correct" && (!correction || correction.length > 600)) {
      throw new FollowupError("followup_missing_correction", "Use the owner's correction in their own words, up to 600 characters.");
    }
    if (action === "revisit" && (!date || date <= now)) {
      throw new FollowupError("followup_invalid_date", "Rechecking needs a time in the future.");
    }
    const change = date === null ? { correction } : { revisitAt: date };
    if (!store.reviseSentFinding(userId, id, change, now)) throw new FollowupError("followup_not_found", "The original subject is unavailable.");
    return date === null ? { corrected: true, findingId: id, correction }
      : { findingId: id, revisitAt: new Date(date).toISOString(), mode: store.settings(userId).mode };
  }

  if (action === "add") {
    const key = text(args.key);
    const title = text(args.title);
    if (!key || !title) {
      throw new FollowupError("followup_missing_subject", "add needs a key and a title.");
    }
    const existing = store.itemByKey(userId, key);
    if (existing && existing.status !== "open") {
      throw new FollowupError(
        "followup_closed",
        "The user already asked you to stop following this subject. Do not restart it unless they ask now, under a new key.",
      );
    }
    const item = store.upsertItem(userId, {
      key,
      title,
      kind: args.kind,
      origin: "agent",
      category: args.kind === "risk" ? "risk" : "asked",
      situation: args.situation,
      goal: args.goal,
      question: text(args.question) || title,
      sourceQuote: args.quote,
      // Something the owner asked for outranks anything Breadboard thought of.
      priority: 9,
      revisitAt: revisitAt(args.revisit_at, now),
    }, now);
    if (!item) throw new FollowupError("followup_invalid", "That subject could not be saved.");
    return {
      watching: true,
      key: item.key,
      title: item.title,
      revisitAt: item.revisitAt ? new Date(item.revisitAt).toISOString() : null,
      note: store.settings(userId).mode === "on"
        ? "Saved. You will look into it and text them if you find something worth telling."
        : "Saved, but they switched unprompted messages off in Settings, so tell them you will bring it up when they next ask, or that they can switch them back on.",
    };
  }

  if (action === "stop") {
    const key = text(args.key);
    if (!key) throw new FollowupError("followup_missing_subject", "stop needs the subject's key.");
    const item = store.setItemStatus(userId, key, "closed", now);
    if (!item) throw new FollowupError("followup_not_found", "You are not following a subject with that key.");
    return { watching: false, key: item.key, title: item.title };
  }

  if (action === "feedback") {
    const findingId = Number(args.finding_id);
    const feedback = text(args.feedback) as FeedbackLabel;
    if (!Number.isSafeInteger(findingId) || !(FEEDBACK_LABELS as readonly string[]).includes(feedback)) {
      throw new FollowupError("followup_invalid_feedback", "feedback needs a finding_id and one of the listed labels.");
    }
    const finding = store.recordFeedback(userId, findingId, feedback, now);
    if (!finding) throw new FollowupError("followup_not_found", "There is no such finding that you sent them.");
    return {
      recorded: feedback,
      findingId,
      mutedCategory: store.mutedCategories(userId, now).has(finding.category) ? finding.category : null,
    };
  }

  if (action === "pause") {
    const days = Math.max(0, Math.min(365, Math.round(Number(args.days) || 0)));
    const settings = store.updateSettings(userId, {
      pausedUntil: days === 0 ? null : now + days * 24 * 60 * 60_000,
    });
    return {
      pausedUntil: settings.pausedUntil ? new Date(settings.pausedUntil).toISOString() : null,
    };
  }

  throw new FollowupError("followup_unknown_action", "Unknown follow-up action.");
}
