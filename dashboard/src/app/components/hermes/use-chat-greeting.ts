"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRecommendations } from '@/app/components/use-recommendations';
import { usePersonalize } from '@/app/components/use-personalize';
import { AUTH_CHANGED_EVENT } from '@/lib/auth-events';
import { completeRecommendationPrompts, type RecommendationUsefulness } from '@/lib/recommendations/types';

import {
  CHAT_GREETING_ROTATION_MS,
  EMPTY_CHAT_GREETING_SIGNALS,
  msUntilNextChatGreeting,
  resolveChatGreeting,
  type ChatGreeting,
  type ChatGreetingGarden,
  type ChatGreetingScope,
  type ChatGreetingSignals,
} from "@/lib/hermes/chat-greeting";

interface Options {
  /** Hidden voice terminals consume prepared cards without regenerating them. */
  enabled?: boolean;
  scope: ChatGreetingScope;
  /** Off-the-record chats greet differently and open with different questions. */
  temporary: boolean;
  /** The garden the chat is open inside — its questions and openers name it. */
  garden?: ChatGreetingGarden | null;
  /** The browser drawer opens with questions about the current page. */
  browser?: boolean;
  pageTitle?: string | null;
  /** Server-read signals let first paint avoid a second request. */
  initialSignals?: ChatGreetingSignals | null;
}

export interface SuggestionDetail {
  label: string;
  /** Checked context for a connected suggestion. Never part of the draft. */
  reason?: string;
  usefulness?: RecommendationUsefulness;
  conversationId?: string;
  lesson?: import("@/lib/personal-context/suggestions").SuggestionLesson;
}

export interface ChatGreetingState {
  /** False until the clock has been read on the client and the signals have landed. */
  ready: boolean;
  greeting: ChatGreeting | null;
  suggestions: string[];
  suggestionSources: Record<string, string>;
  /** Per prompt: where it came from and how useful it is right now. */
  suggestionDetails: Record<string, SuggestionDetail>;
  suggestionScopeKey: string;
}

const NOT_READY: ChatGreetingState = { ready: false, greeting: null, suggestions: [], suggestionSources: {}, suggestionDetails: {}, suggestionScopeKey:'' };

// One fetch per hour serves every terminal in the tab. Opening the dock, closing
// it and opening it again should not cost a round trip, and the answer would be
// the same one anyway until the pools step forward.
let cache: { signals: ChatGreetingSignals; readAt: number } | null = null;

function cachedSignals(): ChatGreetingSignals | null {
  if (!cache) return null;
  if (Date.now() - cache.readAt >= CHAT_GREETING_ROTATION_MS) return null;
  return cache.signals;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/**
 * The route is the only caller, but the empty state is chrome: a payload that
 * has gone strange should cost the greeting its detail, never its render.
 */
function normalizeSignals(value: unknown): ChatGreetingSignals {
  if (!value || typeof value !== "object") return EMPTY_CHAT_GREETING_SIGNALS;
  const raw = value as Record<string, unknown>;
  const minutes = raw.minutesSinceLastPrompt;
  return {
    name: text(raw.name),
    gardenCount: count(raw.gardenCount),
    recentGardens: Array.isArray(raw.recentGardens)
      ? raw.recentGardens
          .map((entry) => {
            const garden = entry as Record<string, unknown> | null;
            const name = text(garden?.name);
            const slug = text(garden?.slug);
            return name && slug ? { name, slug } : null;
          })
          .filter((garden): garden is { name: string; slug: string } => garden !== null)
      : [],
    recentChats: Array.isArray(raw.recentChats)
      ? raw.recentChats
          .map((entry) => text(entry))
          .filter((title): title is string => title !== null)
      : [],
    promptsToday: count(raw.promptsToday),
    minutesSinceLastPrompt:
      typeof minutes === "number" && Number.isFinite(minutes) ? Math.max(0, Math.trunc(minutes)) : null,
    daysSinceJoined: count(raw.daysSinceJoined),
  };
}

/**
 * The greeting and the openers for a blank chat.
 *
 * The clock is read after mount rather than during render, so the server and
 * the first client pass agree on "nothing yet" instead of disagreeing about
 * what hour it is. A timer sleeping to the top of the hour then steps the
 * pools forward and re-reads the activity signals behind them.
 */
export function useChatGreeting({ scope, temporary, garden, browser = false, pageTitle, initialSignals = null, enabled = true }: Options): ChatGreetingState {
  const [personalize] = usePersonalize();
  const allowPersonalContext = enabled && personalize && scope !== 'public' && !temporary;
  const recommendations = useRecommendations({ scope, temporary, gardenSlug: garden?.slug, pageTitle, enabled });
  const initialSignalsRef = useRef(initialSignals);
  const [now, setNow] = useState<Date | null>(null);
  const [signals, setSignals] = useState<ChatGreetingSignals | null>(initialSignals);
  const [rotation, setRotation] = useState(0);

  useEffect(() => {
    const changed = () => {
      cache = null;
      initialSignalsRef.current = null;
      setSignals(null);
      setRotation(value => value + 1);
    };
    window.addEventListener(AUTH_CHANGED_EVENT, changed);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, changed);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;

    function step() {
      if (cancelled) return;
      const at = new Date();
      setNow(at);
      setRotation((current) => current + 1);
      // A second past the boundary, so a timer that fires a hair early does not
      // land back inside the hour it was supposed to leave.
      timer = window.setTimeout(step, msUntilNextChatGreeting(at) + 1_000);
    }

    step();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!allowPersonalContext) return;
    const initial = initialSignalsRef.current;
    if (initial) {
      initialSignalsRef.current = null;
      cache = { signals: initial, readAt: Date.now() };
      return;
    }

    const warm = cachedSignals();
    if (warm) {
      setSignals(warm);
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/chat-greeting", { cache: "no-store" });
        if (!response.ok) throw new Error(`Greeting signals returned ${response.status}`);
        const parsed = normalizeSignals(await response.json());
        if (cancelled) return;
        cache = { signals: parsed, readAt: Date.now() };
        if (!cancelled) setSignals(parsed);
      } catch {
        // A greeting that knows nothing still greets.
        if (!cancelled) setSignals((current) => current ?? EMPTY_CHAT_GREETING_SIGNALS);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [rotation, allowPersonalContext]);

  const gardenName = garden?.name ?? null;
  const gardenSlug = garden?.slug ?? null;
  return useMemo(() => {
    const suggestionScopeKey=JSON.stringify([scope,temporary,gardenSlug,pageTitle,browser,allowPersonalContext]);
    if (now === null || (allowPersonalContext && signals === null)) return {...NOT_READY,suggestionScopeKey};
    const input = {
      signals: allowPersonalContext && signals ? signals : EMPTY_CHAT_GREETING_SIGNALS,
      scope,
      temporary,
      browser,
      garden: gardenName && gardenSlug ? { name: gardenName, slug: gardenSlug } : null,
      now,
    };
    return {
      ready: true,
      greeting: resolveChatGreeting(input),
      // Only cards grounded in the person's own evidence; no generic openers.
      suggestions: completeRecommendationPrompts(recommendations.map(item => item.prompt)),
      suggestionSources: Object.fromEntries(recommendations.map(item => [item.prompt, item.sourceLabel])),
      suggestionDetails: Object.fromEntries(recommendations.map(item => [item.prompt, {
        label: item.sourceLabel, usefulness: item.usefulness, lesson: item.lesson, conversationId: item.conversationId,
        reason: item.sourceIds?.some(id=>id.startsWith("connected-action:")) ? item.reason : undefined,
      }])),
      suggestionScopeKey,
    };
  }, [now, scope, signals, temporary, gardenName, gardenSlug, pageTitle, browser, recommendations, allowPersonalContext]);
}
