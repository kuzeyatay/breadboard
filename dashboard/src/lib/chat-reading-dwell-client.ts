import {
  chatReadingSource, countWords, READING_FLUSH_MS, READING_IDLE_MS, shareVisibleTime,
} from "./reading-dwell.ts";

const ENDPOINT = "/api/reading-dwell";
const INPUTS = ["pointermove", "pointerdown", "wheel", "keydown", "touchstart", "scroll"] as const;

/** Put on each chat row that shows a saved Bread answer; its value is the answer's id. */
export const CHAT_READING_ATTRIBUTE = "data-reading-message";

/** The id reading time is filed under: a saved Bread answer's `msg_` id, else null. */
export function chatAnswerReadingId(
  message: { role?: string; id?: string | number | null } | undefined,
): string | null {
  return message?.role === "assistant" ? chatReadingSource(message.id) : null;
}

/**
 * Reading time for Bread's saved answers in one chat transcript, counted while
 * the transcript is on screen and the reader has used it within
 * READING_IDLE_MS. Answers on screen share each second by their visible words.
 * Only mounted rows are looked at, which in a virtualized list are the ones
 * near the viewport. Returns a stop function that sends what is left.
 */
export function startChatReadingDwell(options: { list: HTMLElement; scroller: HTMLElement }): () => void {
  const counted = new WeakMap<Element, { length: number; words: number }>();
  const pending = new Map<string, number>();
  const refused = new Set<string>();
  let lastInput = Date.now();
  let lastTick = Date.now();
  let lastFlush = Date.now();
  let stopped = false;

  const onInput = (event: Event) => {
    if (event.composedPath().includes(options.scroller)) lastInput = Date.now();
  };
  for (const type of INPUTS) document.addEventListener(type, onInput, { passive: true, capture: true });

  const wordsIn = (row: HTMLElement) => {
    const text = row.textContent ?? "";
    const cached = counted.get(row);
    if (cached?.length === text.length) return cached.words;
    const words = countWords(text);
    counted.set(row, { length: text.length, words });
    return words;
  };

  const visibleAnswers = () => {
    const view = options.scroller.getBoundingClientRect();
    const top = Math.max(view.top, 0);
    const bottom = Math.min(view.bottom, window.innerHeight);
    const left = Math.max(view.left, 0);
    const right = Math.min(view.right, window.innerWidth);
    const visible: Array<{ id: string; words: number; visibleFraction: number }> = [];
    for (const row of options.list.querySelectorAll<HTMLElement>(`:scope > [${CHAT_READING_ATTRIBUTE}]`)) {
      const id = chatReadingSource(row.getAttribute(CHAT_READING_ATTRIBUTE));
      if (!id || refused.has(id)) continue;
      const box = row.getBoundingClientRect();
      const overlap = Math.min(box.bottom, bottom) - Math.max(box.top, top);
      if (overlap <= 0 || box.height <= 0 || Math.min(box.right, right) - Math.max(box.left, left) <= 0) continue;
      visible.push({ id, words: wordsIn(row), visibleFraction: Math.min(1, overlap / box.height) });
    }
    return visible;
  };

  const flush = () => {
    lastFlush = Date.now();
    const answers = [...pending].map(([id, ms]) => [id, Math.round(ms)] as const).filter(([, ms]) => ms >= 1);
    pending.clear();
    if (stopped) return;
    for (const [id, ms] of answers) {
      // Words and the chat's title come from the saved answer on the server.
      void fetch(ENDPOINT, {
        method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true, cache: "no-store",
        body: JSON.stringify({ kind: "chat", source: id, title: "", sections: [{ key: "", heading: "", words: 0, ms }] }),
      }).then(response => {
        if (response.status === 401) stopped = true;
        else if (response.status === 404) refused.add(id);
      }).catch(() => {});
    }
  };

  const timer = window.setInterval(() => {
    const now = Date.now();
    const elapsed = Math.min(2_000, now - lastTick);
    lastTick = now;
    if (document.visibilityState === "visible" && now - lastInput <= READING_IDLE_MS) {
      for (const { section, ms } of shareVisibleTime(visibleAnswers(), elapsed)) {
        pending.set(section.id, (pending.get(section.id) ?? 0) + ms);
      }
    }
    if (now - lastFlush >= READING_FLUSH_MS) flush();
  }, 1_000);
  const onHide = () => { if (document.visibilityState === "hidden") flush(); };
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("pagehide", flush);

  return () => {
    flush();
    stopped = true;
    window.clearInterval(timer);
    for (const type of INPUTS) document.removeEventListener(type, onInput, { capture: true });
    document.removeEventListener("visibilitychange", onHide);
    window.removeEventListener("pagehide", flush);
  };
}
