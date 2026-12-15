"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { speakNotification } from "@/lib/speech/notification-speech";
import { playVoiceCue } from "@/lib/speech/voice-cues";
import { voiceCompanionBridge } from "@/lib/speech/voice-window";
import { onAuthChangeHint } from "@/lib/auth-events";

type Ring = { id: number; state: "ringing" | "playing"; expiresAt: number };
type Action = "poll" | "answer" | "decline" | "spoken" | "failed";
const signedOut = new Error("Sign in to receive calls.");

async function request(action: Action, receiver: string, id?: number, keepalive = false) {
  const response = await fetch("/api/initiative/calls", { method: "POST", cache: "no-store", keepalive,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ action, receiver, id }),
    signal: AbortSignal.timeout(6000) });
  if (response.status === 401) throw signedOut;
  if (!response.ok) throw new Error("The call is no longer available.");
  return response.json();
}

export default function InitiativeCallReceiver() {
  const path = usePathname();
  const allowed = !/^\/(?:api|dictation|notification-overlay|voice-assistant|preview|login|register|auth|share|embed)(?:\/|$)/.test(path);
  const [call, setCall] = useState<Ring | null>(null);
  const current = useRef<Ring | null>(null);
  const receiver = useRef("");
  const audio = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const version = useRef(0);
  function show(next: Ring | null) { current.current = next; setCall(next); }

  useEffect(() => {
    if (!allowed) return;
    receiver.current = crypto.randomUUID();
    const client = receiver.current;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    let denied = false;
    let authRevision = 0;
    // The persistent native microphone window can report document.hidden
    // false while closed. Only advertise a receiver whose controls can open.
    const companion = voiceCompanionBridge();
    let open = !companion, receivedOpen = false;
    const presented = () => open && !document.hidden;
    async function poll() {
      clearTimeout(timer);
      if (!active || denied || polling || (!presented() && !current.current)) return;
      polling = true;
      let delay = 4000;
      const revision = version.current;
      const session = authRevision;
      try {
        const result = await request("poll", client);
        if (session !== authRevision) { delay = 0; return; }
        if (!result.enabled) delay = 60_000;
        if (active && revision === version.current && !busy.current) {
          if (!result.call) { audio.current?.abort(); show(null); }
          else show(result.call);
        }
      } catch (error) {
        if (!active) return;
        // A session change invalidates both late 401s and stale rings.
        if (session !== authRevision) { delay = 0; return; }
        if (error === signedOut) {
          denied = true;
          version.current++;
          busy.current = false;
          audio.current?.abort();
          show(null);
          return;
        }
        if (current.current && Date.now() >= current.current.expiresAt) {
          audio.current?.abort(); show(null);
        }
        delay = 12_000;
      } finally {
        polling = false;
        if (active && !denied && (presented() || current.current)) timer = setTimeout(poll, delay);
      }
    }
    const refresh = () => { if (presented()) void poll(); };
    const auth = () => {
      authRevision++;
      denied = false;
      if (presented() || current.current) void poll();
    };
    const visible = () => {
      if (!presented()) {
        if (!current.current) clearTimeout(timer);
      } else if (denied) auth();
      else refresh();
    };
    const stopAuth = onAuthChangeHint(auth);
    const stopOpen = companion?.onOpen(value => {
      receivedOpen = true;
      open = value;
      visible();
    });
    void companion?.state().then(value => {
      if (active && !receivedOpen) { open = value; visible(); }
    }).catch(() => {});
    const changed = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("breadboard:initiative-settings") : null;
    if (changed) changed.onmessage = refresh;
    window.addEventListener("breadboard:initiative-settings", refresh);
    document.addEventListener("visibilitychange", visible);
    void poll();
    return () => {
      active = false;
      version.current++;
      clearTimeout(timer);
      stopOpen?.();
      stopAuth();
      changed?.close();
      window.removeEventListener("breadboard:initiative-settings", refresh);
      document.removeEventListener("visibilitychange", visible);
      const last = current.current;
      if (last) void request(last.state === "playing" ? "failed" : "decline", client, last.id, true).catch(() => {});
      audio.current?.abort();
      busy.current = false;
      show(null);
    };
  }, [allowed]);

  const ringingId = call?.state === "ringing" ? call.id : null;
  useEffect(() => {
    if (ringingId === null) return;
    playVoiceCue("open");
    const interval = setInterval(() => playVoiceCue("open"), 3200);
    return () => clearInterval(interval);
  }, [ringingId]);

  async function respond(answer: boolean) {
    const ring = current.current;
    if (!ring || busy.current) return;
    busy.current = true;
    const revision = ++version.current;
    const client = receiver.current;
    try {
      if (!answer || ring.state === "playing") {
        audio.current?.abort();
        await request(ring.state === "playing" ? "failed" : "decline", client, ring.id);
        show(null);
        return;
      }
      const result = await request("answer", client, ring.id);
      if (version.current !== revision || typeof result.text !== "string") return;
      const controller = new AbortController();
      audio.current = controller;
      show({ ...ring, state: "playing", expiresAt: Date.now() + 120_000 });
      busy.current = false;
      try {
        await speakNotification(result.text, controller.signal, true);
        controller.signal.throwIfAborted();
        if (version.current === revision) await request("spoken", client, ring.id);
      } catch {
        if (version.current === revision) await request("failed", client, ring.id).catch(() => {});
      } finally {
        if (audio.current === controller) audio.current = null;
      }
    } catch { /* An expired call is delivered through the normal message path. */ }
    finally { if (version.current === revision) { busy.current = false; show(null); } }
  }

  if (!allowed || !call) return null;
  const ringing = call.state === "ringing";
  return <aside role="dialog" aria-label="Call from Bread"
    className="fixed bottom-6 right-6 z-[250] w-72 rounded-2xl border border-[var(--line)] bg-[var(--paper-raised)] p-4 text-[var(--ink)] shadow-xl">
    <p className="text-sm font-semibold">Bread</p>
    <p className="mt-1 text-sm text-[var(--ink-muted)]" role="status">{ringing ? "Calling with a suggestion" : "Reading your suggestion"}</p>
    <div className="mt-3 flex gap-2">
      {ringing && <button type="button" className="rounded-lg bg-[var(--ink)] px-3 py-1.5 text-sm text-[var(--paper)]" onClick={() => void respond(true)}>Answer</button>}
      <button type="button" className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm" onClick={() => void respond(false)}>
        {ringing ? "Message me instead" : "End and send message"}
      </button>
    </div>
  </aside>;
}
