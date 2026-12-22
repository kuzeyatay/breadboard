"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import ViewportPopover from "@/app/components/viewport-popover";
import SettingsAgentMemory from "@/app/components/settings-agent-memory";
import SettingsInteractiveUi from "@/app/components/settings-interactive-answers";
import SettingsAccounts from "@/app/components/settings-accounts";
import SettingsConnections from "@/app/components/settings-connections";
import SettingsMessaging from "@/app/components/settings-messaging";
import SettingsGuardrails from "@/app/components/settings-guardrails";
import SettingsMcp from "@/app/components/settings-mcp";
import SettingsProviders from "@/app/components/settings-providers";
import SettingsSpeech from "@/app/components/settings-speech";
import SettingsSystem from "@/app/components/settings-system";
import SettingsStorage from "@/app/components/settings-storage";
import SettingsVoiceCalibration from "@/app/components/settings-voice-calibration";

export type SettingsTab =
  | "account"
  | "connections"
  | "memory"
  | "voice"
  | "speech"
  | "messaging"
  | "system"
  | "storage";

interface SettingsDialogProps {
  onClose: () => void;
  initialTab?: SettingsTab;
  presentation?: "modal" | "popover";
  /** Keeps loaded tab state warm while the popover is closed. */
  open?: boolean;
  anchorRef?: RefObject<HTMLElement | null>;
}

const TABS: Array<{ value: SettingsTab; label: string; description: string }> = [
  { value: "storage", label: "Storage", description: "Manage storage while preserving your chats and work." },
  {
    value: "account",
    label: "Accounts",
    description:
      "Manage the accounts and services you use with Breadboard.",
  },
  {
    value: "connections",
    label: "Connections",
    description: "Connect apps and MCP servers to Breadboard.",
  },
  {
    value: "memory",
    label: "Memory",
    description: "Manage what Breadboard remembers between chats.",
  },
  {
    value: "voice",
    label: "Tone",
    description: "Match replies to your writing style.",
  },
  {
    value: "system",
    label: "System",
    description: "Customize the instructions Breadboard uses and the guardrails on its replies.",
  },
  {
    value: "speech",
    label: "Voice",
    description: "Choose a speech service for voice conversations, dictation, and reading aloud.",
  },
  {
    value: "messaging",
    label: "Messaging",
    description: "Reach Breadboard from WhatsApp or Telegram.",
  },
];

export default function SettingsDialog({
  onClose,
  initialTab = "account",
  presentation = "modal",
  open = true,
  anchorRef,
}: SettingsDialogProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<SettingsTab>>(
    () => new Set([initialTab]),
  );
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);

  // The workspace popover sits to the left of the picker. Its right edge
  // depends on the selected model's trigger width, not just the viewport.
  useLayoutEffect(() => {
    const panel = dialogRef.current;
    if (!panel || !open || anchorRef || presentation !== "popover") return;
    const fit = () => {
      panel.style.maxWidth = Math.max(0, panel.getBoundingClientRect().right - 12) + "px";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      panel.style.maxWidth = "";
    };
  }, [open, presentation, anchorRef]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    const modal = presentation === "modal";
    if (modal) {
      document.body.style.overflow = "hidden";
      closeRef.current?.focus();
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (!modal || event.key !== "Tab") return;
      const controls = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])',
      );
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (modal) {
        document.body.style.overflow = previousOverflow;
        previouslyFocused?.focus();
      }
    };
  }, [open, presentation]);

  const activeTab = TABS.find((item) => item.value === tab) ?? TABS[0];

  const selectTab = (next: SettingsTab) => {
    setTab(next);
    setVisitedTabs((current) => {
      if (current.has(next)) return current;
      return new Set([...current, next]);
    });
  };

  const panel = (
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={presentation === "modal" ? "true" : undefined}
        aria-labelledby="settings-dialog-title"
        className={`${open ? "flex" : "hidden"} ${presentation === "modal"
          ? "bb-modal-panel neu-dialog max-h-[min(46rem,92vh)] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border text-[var(--ink)]"
          : `${anchorRef ? "min-h-0 w-full" : "absolute bottom-0 right-full z-50 mr-2 max-h-[min(42rem,calc(100vh-2rem))] w-[min(64rem,calc(100vw-2rem))]"} neu-popover flex-col overflow-hidden rounded-2xl border border-[var(--line-strong)] bg-[var(--paper-raised)] text-[var(--ink)] shadow-2xl`}`}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 px-6 pb-4 pt-5">
          <div className="min-w-0">
            <h2
              id="settings-dialog-title"
              className="text-lg font-semibold leading-6 text-[var(--ink-heading)]"
            >
              Settings
            </h2>
            <p className="mt-1 text-sm text-[var(--ink-muted)]">{activeTab.description}</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="neu-button-icon flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)]"
          >
            <svg aria-hidden className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* The strip is fixed furniture: it stays put while the panel under it
            scrolls, and it never scrolls sideways itself — a section you cannot
            see is a section you will not find. `shrink-0` here and on the header
            is what keeps that true; without it both are flex items that give up
            their height to a tall panel, and the strip is squeezed to a sliver.
            The panel is wide enough to hold every section label on one line —
            adding a section without widening it pushes the last one onto a
            second row — and a narrow window wraps them rather than clipping. */}
        <div className="shrink-0 px-6">
          <div
            className="neu-segmented flex w-full flex-wrap gap-1 rounded-xl p-1"
            role="tablist"
            aria-label="Settings sections"
          >
            {TABS.map((item) => (
              <button
                key={item.value}
                type="button"
                role="tab"
                id={`settings-tab-${item.value}`}
                aria-selected={tab === item.value}
                aria-controls={`settings-panel-${item.value}`}
                onClick={() => selectTab(item.value)}
                className={`flex-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm transition ${
                  tab === item.value
                    ? "text-[var(--ink-heading)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-4">
          {visitedTabs.has("storage") ? (
            <div id="settings-panel-storage" role="tabpanel" aria-labelledby="settings-tab-storage" hidden={tab !== "storage"}>
              <SettingsStorage active={tab === "storage"} />
            </div>
          ) : null}
          {visitedTabs.has("system") ? (
            <div id="settings-panel-system" role="tabpanel" aria-labelledby="settings-tab-system" hidden={tab !== "system"}>
              <SettingsInteractiveUi />
              <SettingsSystem />
              <section aria-labelledby="settings-guardrails-heading" className="mt-6 space-y-3 border-t border-[var(--line)] pt-5">
                <div>
                  <h3 id="settings-guardrails-heading" className="text-sm font-medium text-[var(--ink-heading)]">Guardrails</h3>
                  <p className="mt-0.5 text-xs text-[var(--ink-muted)]">Hide personal details in outgoing WhatsApp and Telegram replies.</p>
                </div>
                <SettingsGuardrails />
              </section>
            </div>
          ) : null}
          {visitedTabs.has("account") ? (
            <div
              id="settings-panel-account"
              role="tabpanel"
              aria-labelledby="settings-tab-account"
              hidden={tab !== "account"}
            >
              {/* One list of accounts, with its own add picker, above the
                  services that back them. Neither section sends the reader to
                  the other any more: the two buttons that did were a round
                  trip that signed nothing in. */}
              {/* The rule between the two halves belongs to the providers
                  half, which draws it itself. Held here, it was a line hanging
                  over an empty space for as long as that half was still
                  loading. */}
              <div className="space-y-5">
                <SettingsAccounts />
                <SettingsProviders />
              </div>
            </div>
          ) : null}
          {visitedTabs.has("connections") ? (
            <div
              id="settings-panel-connections"
              role="tabpanel"
              aria-labelledby="settings-tab-connections"
              hidden={tab !== "connections"}
              className="space-y-5"
            >
              <section aria-labelledby="settings-mcp-heading" className="space-y-3">
                <h3 id="settings-mcp-heading" className="text-sm font-medium text-[var(--ink-heading)]">MCP servers</h3>
                <SettingsMcp />
              </section>
              <SettingsConnections />
            </div>
          ) : null}
          {visitedTabs.has("memory") ? (
            <div
              id="settings-panel-memory"
              role="tabpanel"
              aria-labelledby="settings-tab-memory"
              hidden={tab !== "memory"}
            >
              <SettingsAgentMemory />
            </div>
          ) : null}
          {visitedTabs.has("speech") ? (
            <div
              id="settings-panel-speech"
              role="tabpanel"
              aria-labelledby="settings-tab-speech"
              hidden={tab !== "speech"}
            >
              <SettingsSpeech />
            </div>
          ) : null}
          {visitedTabs.has("messaging") ? (
            <div
              id="settings-panel-messaging"
              role="tabpanel"
              aria-labelledby="settings-tab-messaging"
              hidden={tab !== "messaging"}
            >
              <SettingsMessaging />
            </div>
          ) : null}
          {visitedTabs.has("voice") ? (
            <div
              id="settings-panel-voice"
              role="tabpanel"
              aria-labelledby="settings-tab-voice"
              hidden={tab !== "voice"}
            >
              <SettingsVoiceCalibration />
            </div>
          ) : null}
        </div>
      </div>
  );

  if (presentation === "popover") return anchorRef ? (
    <ViewportPopover
      anchorRef={anchorRef}
      ariaLabel="Settings panel"
      role="dialog"
      onClose={onClose}
      open={open}
      portal={false}
      maxHeight={672}
      className="fixed z-[110] flex w-[min(64rem,calc(100vw-24px))]"
    >
      {panel}
    </ViewportPopover>
  ) : panel;

  if (!open) return null;

  return (
    <div
      className="bb-modal-backdrop fixed inset-0 z-[130] flex items-center justify-center px-4 py-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {panel}
    </div>
  );
}
