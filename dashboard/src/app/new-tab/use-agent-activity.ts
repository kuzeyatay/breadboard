"use client";

import { useEffect, useState } from "react";
import { pageWorkAllowed, presentedInterval } from "@/lib/presented-work";
import { sameJsonValue } from "@/lib/same-json-value";

import type { NotchActivityPayload, NotchActivitySession, NotchProviderId } from "@/lib/usage-notch";

type Activity = Pick<NotchActivityPayload, "providers">;
const STATES = new Set(["working", "waiting", "complete", "idle"]);

function session(value: unknown): value is NotchActivitySession {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<NotchActivitySession>;
  return typeof row.id === "string" && typeof row.name === "string" && typeof row.detail === "string"
    && typeof row.since === "string" && typeof row.state === "string" && STATES.has(row.state);
}

function payload(value: unknown): Activity | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<NotchActivityPayload>;
  if (typeof candidate.captured_at !== "string" || !candidate.providers || typeof candidate.providers !== "object") return null;
  const providers: NotchActivityPayload["providers"] = {};
  for (const id of ["anthropic", "chatgpt", "google"] as NotchProviderId[]) {
    const rows = candidate.providers[id];
    if (Array.isArray(rows)) providers[id] = rows.filter(session);
  }
  return { providers };
}

/** Activity is local and cheap, so it follows Codenotch's two-second cadence. */
export function useAgentActivity() {
  const [activity, setActivity] = useState<Activity>({ providers: {} });
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || !pageWorkAllowed()) return;
      pending = true;
      let success = false;
      try {
        const response = await fetch("/api/agent-activity", {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
        });
        if (!response.ok) return;
        const next = payload(await response.json());
        if (next && !controller.signal.aborted) {
          // Elapsed labels follow the usage clock. A newer capture time alone
          // changes none of the session rows displayed in the quota rings.
          setActivity((previous) => sameJsonValue(previous.providers, next.providers) ? previous : next);
          success = true;
        }
      } catch {
        // Preserve the last real state through a transient local read failure.
      } finally {
        pending = false;
        poll.settled(success);
      }
    }
    const poll = presentedInterval(refresh, 2_000, { focus: true });
    void refresh();
    return () => {
      poll.stop();
      controller.abort();
    };
  }, []);

  return activity;
}
