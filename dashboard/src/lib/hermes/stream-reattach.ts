// Whether a broken connection to the agent ends the turn, or is waited out.
//
// The agent runs in its own process. When the dashboard is restarted, stopped
// under memory pressure, or briefly cannot reach Breadboard's Runtime, the
// agent keeps working: on 2026-11-28 it opened a skill two minutes after the
// dashboard was killed, then had every command refused ("A current Terminal
// run is required") because the replacement pump had already failed the turn
// over a single "This operation was aborted" from a timed-out lease request.
//
// A submitted turn whose run is still active is therefore re-attached, with a
// short backoff, for a bounded window. Re-attaching asks the agent for the
// turn's durable result, so a turn that finished meanwhile is delivered and a
// turn that is still running keeps streaming. The window stays inside the
// stream supervisor's inactivity limit, which remains the final bound.

import { RUNTIME_INACTIVITY_TIMEOUT_MS } from "./stream-supervisor.ts";

/** How long one outage may be waited out before the turn is failed. */
export const STREAM_REATTACH_WINDOW_MS = Math.min(150_000, RUNTIME_INACTIVITY_TIMEOUT_MS - 15_000);
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 10_000;

export interface StreamReattachInput {
  /** The pump aborted the subscription itself (rebind, timeout, stop). */
  ownAbort: boolean;
  /** The supervisor already failed this turn with its own explanation. */
  supervisorTimedOut: boolean;
  /** The answer is already saved. */
  persisted: boolean;
  /** The turn's durable run is still the active one. */
  runActive: boolean;
  /** The prompt reached the agent, so there is a turn to re-attach to. */
  submitted: boolean;
  /** Out of memory/disk at startup: waiting will not help. */
  resourceFailure: boolean;
  /** When this outage began; undefined for the first failure. */
  outageStartedAt?: number;
  /** Failed attach attempts so far in this outage. */
  attempts: number;
  now: number;
}

export type StreamReattachDecision =
  | { reattach: false }
  | { reattach: true; delayMs: number; outageStartedAt: number };

export function streamReattachDecision(input: StreamReattachInput): StreamReattachDecision {
  if (
    input.ownAbort ||
    input.supervisorTimedOut ||
    input.persisted ||
    !input.runActive ||
    !input.submitted ||
    input.resourceFailure
  ) {
    return { reattach: false };
  }
  const outageStartedAt = input.outageStartedAt ?? input.now;
  if (input.now - outageStartedAt >= STREAM_REATTACH_WINDOW_MS) return { reattach: false };
  const delayMs = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, input.attempts));
  return { reattach: true, delayMs, outageStartedAt };
}

/**
 * A failure that reaches a person must say what happened. The bare
 * "This operation was aborted" told them nothing and offered no next step.
 */
export const STREAM_CONNECTION_LOST_MESSAGE =
  "Breadboard lost its connection to the agent while it was working on this (Breadboard restarted or ran low on memory). What it already did is kept. Send “continue” or regenerate to pick up from there.";

export function isConnectionAbort(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const message = (error as { message?: unknown }).message;
  return name === "AbortError" ||
    (typeof message === "string" && /^(?:This operation was aborted|Aborted)\.?$/i.test(message.trim()));
}
