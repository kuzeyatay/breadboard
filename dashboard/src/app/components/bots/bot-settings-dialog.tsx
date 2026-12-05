"use client";

import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import BotsPanel from "./bots-panel";

export default function BotSettingsDialog({ botId, onClose }: { botId?: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
  }, []);
  return <dialog ref={ref} aria-label={botId ? "Bot settings" : "Manage bots"} onClose={onClose}
    className="fixed inset-0 m-auto max-h-[82dvh] w-[min(94vw,38rem)] overflow-auto rounded-2xl border border-[var(--line)] bg-[var(--paper-raised)] p-4 text-[var(--ink)] backdrop:bg-black/40">
    <button type="button" aria-label="Close bot settings" className="ml-auto flex h-8 w-8 items-center justify-center rounded-full hover:bg-[var(--paper-strong)]" onClick={() => ref.current?.close()}><X size={15} /></button>
    <BotsPanel key={botId} editBotId={botId} onNavigate={() => ref.current?.close()} />
  </dialog>;
}
