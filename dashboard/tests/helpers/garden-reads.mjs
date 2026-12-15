import assert from "node:assert/strict";
import fs from "node:fs";
import { transformSync } from "esbuild";

// Exercise the workspace's actual rail, prepared request and transcript
// callbacks together. Only the surrounding component's hooks and data are fake.
export function gardenReads(fetch, initialChatId = null, parallelChatReadEnabled = true, { historyEpoch = 0, initialRows } = {}) {
  const source = fs.readFileSync(new URL("../../src/app/gardens/[clusterSlug]/workspace-client.tsx", import.meta.url), "utf8");
  const segment = (start, end) => {
    const from = source.indexOf(start), to = source.indexOf(end, from);
    assert.ok(from > 0 && to > from);
    return source.slice(from, to);
  };
  const { code } = transformSync([
    segment("  const summaryReads = ", "  const fetchChatSessions = "),
    segment("  const requestedTranscript = ", "  loadChatTranscriptRef.current = "),
  ].join("\n"), { loader: "ts" });
  const window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  // Two isolated realms use the production sign-in hint module with only
  // the message transport replaced, so no real profile receives a hint.
  const ports = new Set();
  class Channel {
    constructor(name) { this.name = name; ports.add(this); }
    close() { ports.delete(this); }
    postMessage(data) {
      for (const other of ports) if (other !== this && other.name === this.name) other.onmessage?.({ data });
    }
  }
  const authSource = fs.readFileSync(new URL("../../src/lib/auth-events.ts", import.meta.url), "utf8");
  const authModule = new Function("module", "window", "BroadcastChannel",
    transformSync(authSource, { loader:"ts", format:"cjs" }).code + "\nreturn module.exports;");
  const auth = authModule({}, window, Channel);
  const peer = authModule({}, new EventTarget(), Channel);
  const ref = current => ({ current });
  const rows = ref(initialRows ?? [{ id: 8, isOwn: true, active: false, updated_at: "first" }]);
  const activeChatIdRef = ref(initialChatId ? Number(initialChatId) : null);
  const cleanups = [], deadlines = [];
  const context = {
    window, fetch, initialChatId, clusterSlug: "garden", viewerUserId: 7, onAuthChangeHint:auth.onAuthChangeHint,
    isOwner: true, clusterVisibility: "private", activeChatIdRef, viewPublicChats: false, canViewPublicChats: false, parallelChatReadEnabled,
    AbortSignal: { any: signals => AbortSignal.any(signals), timeout(ms) {
      assert.ok(ms > 0 && ms <= 30_000);
      const deadline = new AbortController();
      deadlines.push(() => deadline.abort(new DOMException("Deadline", "TimeoutError")));
      return deadline.signal;
    } },
    useRef: ref, useCallback: fn => fn, useEffect: fn => cleanups.push(fn()),
    chatHistoryEpoch: ref(historyEpoch), deletingChatIds: ref(new Set()), failedChatWritesRef: ref(new Set()),
    chatSessionsRef: rows, loadedTranscriptsRef: ref(new Map()), transcriptLoadsRef: ref(new Map()),
    gardenTurnObserversRef: ref(new Map()), inFlightChatMessagesRef: ref(new Map()),
    setChatSessions: change => { rows.current = change(rows.current); },
    reconcileInlineQuestionMessages: messages => messages, preserveInlineQuestionMessages: messages => messages,
  };
  const callbacks = new Function(...Object.keys(context), code + "\nreturn {readSummary,loadChatTranscript,prefetchChatTranscript};")(...Object.values(context));
  return {
    ...callbacks, activeChatIdRef, rows, deadlines, window, auth, peer, ports,
    dispose: () => cleanups.forEach(fn => fn?.()),
  };
}
