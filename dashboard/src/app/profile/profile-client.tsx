"use client";

import { loadingIconMotion } from "@/app/components/loading-icon-motion";
import { useTabLifecycle } from "@/app/components/use-tab-lifecycle";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { OptionalComponentsSection } from "./optional-components-section";
import { invalidateAssistantPreferences, patchAssistantPreferences } from "@/lib/assistant-bootstrap-client";
import { useRouter } from "next/navigation";
import SignOutButton from "@/app/components/sign-out-button";
import { FileArchive, FolderOpen, RefreshCw } from "lucide-react";

import BackLink from "@/app/components/back-link";
import NavbarPath from "@/app/components/navbar-path";
import SettingsSectionNav from "@/app/components/settings-section-nav";
import NavbarFlowerWind from "@/app/components/navbar-flower-wind";
import DefaultModelPanel, { FallbackModelPanel } from "./default-model-panel";

import BrowserProfilePanel from "./browser-profile-panel";
import DownloadSettingsPanel from "./download-settings-panel";
import MemorySaverPanel from "./memory-saver-panel";
import ContactsPanel from "./contacts-panel";
import CalendarSyncPanel from "./calendar-sync-panel";
import ClapActionPanel from "./clap-action-panel";
import VoiceAssistantPanel from "./voice-assistant-panel";
import UsageLedgerPanel from "./usage-ledger-panel";
import PlanUsagePanel from "./plan-usage-panel";
import KeyboardShortcutsPanel from "./keyboard-shortcuts-panel";
import { CrumbsAccountSection } from "@/app/crumbs/crumbs-client";
import type { ClapActionSettings } from "@/lib/profile/clap-action";
import type { Contact } from "@/lib/contacts/types.ts";
import type { CalendarCollection } from "@/lib/calendar/types.ts";
import {
  MONTH_ABBREVIATIONS,
  WEEKDAY_ABBREVIATIONS,
  formatLongDate,
  formatShortDate,
} from "@/lib/calendar/format.ts";
import {
  NAVBAR_SHORTCUTS,
  type NavbarShortcuts,
} from "@/lib/profile/navbar-shortcuts.ts";
import { formatUsd } from "@/lib/profile/model-pricing.ts";
import type {
  ActivityDay,
  AuditEntry,
  ProfileCost,
  ProfileLatency,
  ProfileMemory,
  ProfilePhrases,
  ProfileReliability,
  ProfileStats,
  GardenUse,
} from "@/lib/profile/stats.ts";
import type {
  ReviewChannel,
  ReviewStats,
  ReviewUserSettings,
} from "@/lib/review/types.ts";
import {
  APP_THEME_MODE_CHANGE_EVENT,
  APP_THEME_MODE_STORAGE_KEY,
  applyAppThemeMode,
  getStoredAppThemeMode,
  rememberAppThemeLocation,
} from "@/lib/app-theme.ts";
import {
  announceCurrentLocationChange,
  clearStoredCurrentLocationPreference,
  getStoredCurrentLocationPreference,
  normalizeCurrentLocationSnapshot,
  subscribeCurrentLocation,
  writeStoredCurrentLocationPreference,
  type CurrentLocationPreference,
  type CurrentLocationSnapshot,
} from "@/lib/current-location.ts";
import {
  inDesktopShell,
  requestCurrentLocationFix,
  resolveCurrentLocationLabel,
} from "@/lib/current-location-source.ts";
import { persistCurrentLocationPreference } from "@/app/components/current-location-preference.ts";
import {
  startupSoundControl,
  type StartupSoundControl,
} from "@/lib/desktop-startup-sound.ts";
import {
  getNotificationSoundEnabled,
  setNotificationSoundEnabled,
  subscribeNotificationSound,
} from "@/lib/notification-sound";
import {
  getChatRailSoundEnabled,
  setChatRailSoundEnabled,
  subscribeChatRailSound,
} from "@/lib/chat-lens-sound";
import { setBroskiEnabled } from "@/app/components/effects/broski/broski-stage";
import { useBroskiEnabled } from "@/app/components/effects/broski/broski-persona";
import {
  browserNavigationControl,
  type BrowserNavigationControl,
} from "@/lib/desktop-browser-tabs.ts";
import {
  breadboardRestartControl,
  type BreadboardRestartControl,
} from "@/lib/desktop-app-restart.ts";
import {
  breadboardDiagnosticsControl,
  type BreadboardDiagnosticsControl,
} from "@/lib/desktop-diagnostics.ts";

const numbers = new Intl.NumberFormat("en-US");

function formatCount(value: number): string {
  return numbers.format(value);
}

/** "1.89B", "5.8M", "12.4k", "812" — a headline number that fits in a tile. */
function formatCompact(value: number): string {
  if (value >= 1_000_000_000) return `${Number((value / 1_000_000_000).toFixed(2))}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return formatCount(value);
}

function formatDuration(ms: number): string {
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 1) return "under a minute";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/**
 * A duration written at the scale it actually happened.
 *
 * `formatDuration` rounds to whole minutes, which turns every normal reply into
 * "under a minute" — true, and the opposite of informative when the thing being
 * described is an eight-second wait.
 */
function formatShortDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function dateOnly(value: string): string {
  return value.slice(0, 10);
}

/** "3 hours ago" while that is still the useful framing, a date afterwards. */
function relativeTime(value: string): string {
  const at = Date.parse(value.replace(" ", "T"));
  if (!Number.isFinite(at)) return formatShortDate(dateOnly(value));
  const minutes = Math.floor(Math.max(0, Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatShortDate(dateOnly(value));
}

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

// ------------------------------------------------------------------ pieces

function Card({
  title,
  hint,
  children,
  className,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`neu-surface-raised rounded-2xl border border-gray-800 p-5 ${className ?? ""}`}
    >
      <header className="mb-4">
        <h2 className="text-sm font-semibold text-white">{title}</h2>
        {hint && <p className="mt-0.5 text-xs text-gray-500">{hint}</p>}
      </header>
      {children}
    </section>
  );
}

/**
 * One card inside a balanced column set. Multi-column layout is free to split a
 * block across the column boundary, which would tear a card in half, so every
 * item opts out and the browser breaks between cards instead.
 */
function Packed({ children }: { children: React.ReactNode }) {
  return <div className="mb-4 break-inside-avoid">{children}</div>;
}

function Stat({ value, label, hint }: { value: string; label: string; hint?: string }) {
  return (
    <div className="neu-surface rounded-xl border border-gray-800 px-4 py-3">
      <div className="text-2xl font-semibold leading-tight text-white">{value}</div>
      <div className="mt-0.5 text-xs font-medium text-gray-400">{label}</div>
      {hint && <div className="mt-1 text-[11px] text-gray-600">{hint}</div>}
    </div>
  );
}

/** A labelled proportional bar. `share` is 0–1 of the row's own maximum. */
function Bar({
  label,
  value,
  share,
  href,
  meta,
}: {
  label: string;
  value: string;
  share: number;
  href?: string;
  meta?: string;
}) {
  const name = href ? (
    <Link href={href} className="truncate text-gray-300 transition-colors hover:text-white">
      {label}
    </Link>
  ) : (
    <span className="truncate text-gray-300">{label}</span>
  );

  return (
    <div className="grid grid-cols-[minmax(0,9rem)_1fr_auto] items-center gap-3 text-xs">
      {name}
      <span
        className="neu-progress-track h-2 overflow-hidden rounded-full"
        role="presentation"
      >
        <span
          className="block h-full rounded-full"
          style={{
            width: `${Math.max(2, Math.round(share * 100))}%`,
            background: "var(--botanical)",
          }}
        />
      </span>
      <span className="tabular-nums text-gray-500">
        {value}
        {meta && <span className="ml-2 text-gray-600">{meta}</span>}
      </span>
    </div>
  );
}

/** The five-step scale the grid and its legend both draw from. */
function cellColor(level: number): string {
  if (level <= 0) return "color-mix(in srgb, var(--line) 45%, var(--paper-surface))";
  const strength = [0, 26, 46, 68, 92][level] ?? 92;
  return `color-mix(in srgb, var(--botanical) ${strength}%, var(--paper-surface))`;
}

function ActivityGrid({ days, weeks }: { days: ActivityDay[]; weeks: number }) {
  const max = days.reduce((best, day) => Math.max(best, day.count), 0);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const selectedDay = days.find((day) => day.date === selectedDate) ?? null;

  const columns = useMemo(() => {
    const grouped: ActivityDay[][] = [];
    for (let index = 0; index < weeks; index += 1) {
      grouped.push(days.slice(index * 7, index * 7 + 7));
    }
    return grouped;
  }, [days, weeks]);

  const monthLabels = columns.map((week, index) => {
    const month = week[0]?.date.slice(5, 7);
    const previous = columns[index - 1]?.[0]?.date.slice(5, 7);
    return index === 0 || month === previous
      ? ""
      : (MONTH_ABBREVIATIONS[Number(month) - 1] ?? "");
  });

  if (max === 0) {
    return (
      <div className="neu-inset rounded-xl px-4 py-8 text-center">
        <p className="text-sm text-gray-400">No prompt activity in this period.</p>
        <p className="mt-1 text-xs text-gray-600">
          This chart will fill from your real conversations as you use Breadboard.
        </p>
      </div>
    );
  }

  return (
    <figure aria-label={`Prompt activity over the last ${weeks} weeks`}>
      <div className="overflow-x-auto pb-1">
        <div className="inline-flex min-w-full gap-2">
          <div className="flex shrink-0 flex-col justify-end gap-[3px] pb-0 pt-[18px] text-[10px] text-gray-600">
            {WEEKDAY_ABBREVIATIONS.map((day, index) => (
              <span key={day} className="h-[11px] leading-[11px]">
                {index % 2 === 1 ? day : ""}
              </span>
            ))}
          </div>

          <div>
            <div className="mb-1 flex gap-[3px] text-[10px] leading-[14px] text-gray-600">
              {monthLabels.map((label, index) => (
                <span key={index} className="w-[11px] shrink-0 whitespace-nowrap">
                  {label}
                </span>
              ))}
            </div>
            <div className="flex gap-[3px]">
              {columns.map((week, weekIndex) => (
                <div key={weekIndex} className="flex flex-col gap-[3px]">
                  {week.map((day) => {
                    const level =
                      day.count === 0 ? 0 : Math.max(1, Math.ceil((day.count / max) * 4));
                    const promptLabel = day.count === 1 ? "1 prompt" : `${day.count} prompts`;
                    const selected = selectedDate === day.date;
                    return (
                      <button
                        key={day.date}
                        type="button"
                        disabled={day.future}
                        aria-label={
                          day.future
                            ? `${formatLongDate(day.date)}: future date`
                            : `${formatLongDate(day.date)}: ${promptLabel}`
                        }
                        aria-pressed={day.future ? undefined : selected}
                        onClick={() => setSelectedDate(day.date)}
                        className="h-[11px] w-[11px] rounded-[2px] transition-transform hover:scale-125 focus-visible:z-10 focus-visible:scale-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--botanical)] disabled:pointer-events-none"
                        style={{
                          background: day.future ? "transparent" : cellColor(level),
                          opacity: day.future ? 0.35 : 1,
                          boxShadow: selected
                            ? "0 0 0 2px var(--paper-surface), 0 0 0 4px var(--botanical)"
                            : day.future
                              ? "inset 0 0 0 1px color-mix(in srgb, var(--line) 60%, transparent)"
                              : undefined,
                        }}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="mt-3 flex items-center gap-1.5 text-[10px] text-gray-600">
        <span>Quieter</span>
        {[0, 1, 2, 3, 4].map((level) => (
          <span
            key={level}
            className="h-[11px] w-[11px] rounded-[2px]"
            style={{ background: cellColor(level) }}
          />
        ))}
        <span>Busier</span>
      </div>

      <figcaption className="neu-inset mt-4 min-h-16 rounded-xl px-3.5 py-3" aria-live="polite">
        {selectedDay ? (
          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <strong className="text-sm font-medium text-gray-200">
                {formatLongDate(selectedDay.date)}
              </strong>
              <span className="text-xs tabular-nums text-gray-500">
                {selectedDay.count === 1 ? "1 prompt" : `${selectedDay.count} prompts`}
              </span>
            </div>
            {selectedDay.conversations.length === 0 ? (
              <p className="mt-1.5 text-xs text-gray-600">No conversations on this day.</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {selectedDay.conversations.slice(0, 4).map((conversation) => (
                  <li
                    key={conversation.id}
                    className="flex min-w-0 items-center justify-between gap-3 text-xs"
                  >
                    <span className="min-w-0 truncate text-gray-400">
                      {conversation.title}
                      {conversation.garden && (
                        <Link
                          href={`/gardens/${conversation.garden.slug}`}
                          className="ml-1.5 text-gray-600 transition-colors hover:text-gray-300"
                        >
                          in {conversation.garden.name}
                        </Link>
                      )}
                    </span>
                    <span className="shrink-0 tabular-nums text-gray-600">
                      {conversation.prompts} prompt{conversation.prompts === 1 ? "" : "s"}
                    </span>
                  </li>
                ))}
                {selectedDay.conversations.length > 4 && (
                  <li className="text-xs text-gray-600">
                    +{selectedDay.conversations.length - 4} more conversations
                  </li>
                )}
              </ul>
            )}
          </div>
        ) : (
          <p className="text-xs text-gray-600">
            Select a day to see the conversations behind its count.
          </p>
        )}
      </figcaption>
    </figure>
  );
}

function HourHistogram({ hours }: { hours: number[] }) {
  const max = hours.reduce((best, value) => Math.max(best, value), 0);
  const total = hours.reduce((sum, value) => sum + value, 0);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);

  if (total === 0) {
    return (
      <div className="neu-inset rounded-xl px-4 py-8 text-center">
        <p className="text-sm text-gray-400">No work rhythm yet.</p>
        <p className="mt-1 text-xs text-gray-600">Your real prompt times will appear here.</p>
      </div>
    );
  }

  return (
    <figure aria-label="Prompts by hour of day">
      <div className="flex h-24 items-end gap-[3px]">
        {hours.map((value, hour) => {
          const promptLabel = value === 1 ? "1 prompt" : `${value} prompts`;
          const selected = selectedHour === hour;
          return (
            <button
              key={hour}
              type="button"
              aria-label={`${hourLabel(hour)}: ${promptLabel}`}
              aria-pressed={selected}
              onClick={() => setSelectedHour(hour)}
              className="group flex h-full flex-1 items-end rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--botanical)]"
            >
              <span
                className="block w-full rounded-t-[2px] transition-[height,background-color] group-hover:brightness-110"
                style={{
                  height: `${Math.max(2, Math.round((value / max) * 100))}%`,
                  background: selected
                    ? "var(--botanical)"
                    : value === 0
                      ? "color-mix(in srgb, var(--line) 55%, var(--paper-surface))"
                      : "color-mix(in srgb, var(--botanical) 78%, var(--paper-surface))",
                }}
              />
            </button>
          );
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-[10px] text-gray-600">
        <span>00:00</span>
        <span>06:00</span>
        <span>12:00</span>
        <span>18:00</span>
        <span>23:00</span>
      </div>
      <figcaption className="mt-2 min-h-5 text-xs text-gray-500" aria-live="polite">
        {selectedHour === null
          ? "Select an hour for its exact count."
          : `${hourLabel(selectedHour)} — ${formatCount(hours[selectedHour])} prompt${hours[selectedHour] === 1 ? "" : "s"} (${Math.round((hours[selectedHour] / total) * 100)}% of your activity)`}
      </figcaption>
    </figure>
  );
}

function WeekdayHistogram({ weekdays }: { weekdays: number[] }) {
  const max = weekdays.reduce((best, value) => Math.max(best, value), 0);
  const total = weekdays.reduce((sum, value) => sum + value, 0);
  const [selectedWeekday, setSelectedWeekday] = useState<number | null>(null);

  if (total === 0) return null;

  return (
    <figure className="mt-5" aria-label="Prompts by weekday">
      <div className="grid grid-cols-7 gap-1.5">
        {weekdays.map((value, index) => {
          const selected = selectedWeekday === index;
          return (
            <div key={index} className="text-center">
              <button
                type="button"
                aria-label={`${WEEKDAY_ABBREVIATIONS[index]}: ${value} prompt${value === 1 ? "" : "s"}`}
                aria-pressed={selected}
                onClick={() => setSelectedWeekday(index)}
                className="group flex h-12 w-full items-end justify-center rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--botanical)]"
              >
                <span
                  className="block w-full rounded-t-[2px] transition-[height,background-color] group-hover:brightness-110"
                  style={{
                    height: `${Math.max(3, Math.round((value / max) * 100))}%`,
                    background: selected
                      ? "var(--botanical)"
                      : "color-mix(in srgb, var(--botanical) 42%, var(--paper-surface))",
                  }}
                />
              </button>
              <div className="mt-1 text-[10px] text-gray-600">
                {WEEKDAY_ABBREVIATIONS[index]}
              </div>
            </div>
          );
        })}
      </div>
      <figcaption className="mt-2 min-h-5 text-xs text-gray-500" aria-live="polite">
        {selectedWeekday === null
          ? "Select a day for its exact count."
          : `${WEEKDAY_ABBREVIATIONS[selectedWeekday]} — ${formatCount(weekdays[selectedWeekday])} prompt${weekdays[selectedWeekday] === 1 ? "" : "s"} (${Math.round((weekdays[selectedWeekday] / total) * 100)}% of your activity)`}
      </figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------- shortcuts

function Switch({
  checked,
  label,
  busy,
  onChange,
}: {
  checked: boolean;
  label: string;
  busy: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={busy}
      onClick={onChange}
      className={`neu-inset relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${
        checked ? "bg-[var(--botanical)]" : "bg-[var(--line-strong)]"
      }`}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-[var(--paper-raised)] shadow transition-transform ${
          checked ? "translate-x-5" : ""
        }`}
      />
    </button>
  );
}

function subscribeThemeMode(onChange: () => void): () => void {
  const handleStorage = (event: StorageEvent) => {
    if (event.key === APP_THEME_MODE_STORAGE_KEY) onChange();
  };
  window.addEventListener(APP_THEME_MODE_CHANGE_EVENT, onChange);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(APP_THEME_MODE_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", handleStorage);
  };
}

function currentThemeMode() {
  return getStoredAppThemeMode(window.localStorage);
}

function ThemePanel() {
  const mode = useSyncExternalStore(
    subscribeThemeMode,
    currentThemeMode,
    () => "manual" as const,
  );
  const [locationStatus, setLocationStatus] = useState<
    "idle" | "locating" | "precise" | "fallback"
  >("idle");
  const automatic = mode === "sun";

  async function requestLocalSunTimes(): Promise<void> {
    setLocationStatus("locating");
    // A week-old fix is ample for sunrise and sunset, which move by minutes.
    const attempt = await requestCurrentLocationFix({ maxAgeMs: 7 * 86_400_000 });
    if (!attempt.ok) {
      setLocationStatus("fallback");
      return;
    }
    rememberAppThemeLocation({
      latitude: attempt.fix.latitude,
      longitude: attempt.fix.longitude,
    });
    setLocationStatus("precise");
  }

  function toggleAutomaticTheme() {
    if (automatic) {
      applyAppThemeMode("manual");
      setLocationStatus("idle");
      return;
    }
    applyAppThemeMode("sun");
    void requestLocalSunTimes();
  }

  const status =
    locationStatus === "locating"
      ? "Finding today’s local sunrise and sunset."
      : locationStatus === "precise"
        ? "Using coarse location stored only on this device."
        : locationStatus === "fallback"
          ? "Location is unavailable, so sunrise and sunset use 06:00 and 18:00 local time."
          : automatic
            ? "Light during local daylight; dark after sunset."
            : "Your selected Light or Dark theme stays fixed.";

  return (
    <Card title="Theme" hint="Let Breadboard follow the daylight where you are.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Sunrise to sunset</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">{status}</p>
        </div>
        <Switch
          checked={automatic}
          label="Automatically use light theme after sunrise and dark theme after sunset"
          busy={false}
          onChange={toggleAutomaticTheme}
        />
      </div>
    </Card>
  );
}

function ThoughtTopologyPanel({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/assistant-preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ switches: { thoughtTopologyAutoUpdate: !enabled } }),
      });
      if (!response.ok) throw new Error("Could not save the Thought Topology preference.");
      setEnabled(!enabled);
    } catch {
      setError("Could not save the Thought Topology preference. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Thought Topology" hint="Choose when your gardens’ maps update.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Auto-update Thought Topology</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled
              ? "Maps update automatically as your gardens change."
              : "Use the retry icon on an outdated map to update it."}
          </p>
        </div>
        <Switch checked={enabled} label="Auto-update Thought Topology" busy={busy} onChange={toggle} />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function WebPdfCleanupPanel({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/assistant-preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ switches: { webPdfCleanup: !enabled } }),
      });
      if (!response.ok) throw new Error("save failed");
      setEnabled(!enabled);
    } catch {
      setError("Could not save the PDF cleanup preference. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Website PDFs and opened files" hint="PDFs from links, and PDFs, images and videos you open from a new tab, are kept on this computer so they reopen after a restart.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Clean up unopened files</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled
              ? "Files you have not opened for 30 days are removed."
              : "These files are kept until you delete them."}
          </p>
        </div>
        <Switch checked={enabled} label="Clean up unopened files" busy={busy} onChange={toggle} />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function IntermediateResponsesPanel({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/assistant-preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ switches: { intermediateResponses: !enabled } }),
      });
      if (!response.ok) throw new Error("save failed");
      invalidateAssistantPreferences();
      setEnabled(!enabled);
    } catch {
      setError("Could not save the intermediate responses preference. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Intermediate responses" hint="See Bread's reply as it is written, before the turn finishes.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Stream replies while Bread works</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled
              ? "A draft answer appears right away. Notes written before a tool move into Thinking, and the final answer replaces the draft."
              : "The answer appears once, when Bread has finished."}
          </p>
        </div>
        <Switch checked={enabled} label="Stream replies while Bread works" busy={busy} onChange={toggle} />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function SteerOnSendPanel({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    const next = !enabled;
    setBusy(true);
    setError(null);
    try {
      await patchAssistantPreferences({ switches: { steerOnSend: next } });
      setEnabled(next);
    } catch {
      setError("Could not save the steering preference. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Messages sent while Bread works" hint="What happens to a message you send before the current answer has finished.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Steer the answer right away</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled
              ? "The message goes into the answer being written at once. If the answer cannot take it yet, it waits and is applied at the first opening."
              : "The message waits in the queue above the composer. Press Steer on it to apply it to the answer being written, or leave it to be sent next."}
          </p>
        </div>
        <Switch checked={enabled} label="Steer the answer right away" busy={busy} onChange={toggle} />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function TerminalWindowPanel({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    const next = !enabled;
    setBusy(true);
    setError(null);
    try {
      await patchAssistantPreferences({ switches: { headlessTerminals: next } });
      setEnabled(next);
    } catch {
      setError("Could not save your terminal preference. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Terminal commands" hint="Choose whether new commands open a terminal window on Windows.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Run terminals headlessly</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">Command output is available in chat in either mode.</p>
        </div>
        <Switch checked={enabled} label="Run terminals headlessly" busy={busy} onChange={toggle} />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function BroskiPanel() {
  const enabled = useBroskiEnabled();
  const [error, setError] = useState<string | null>(null);

  return (
    <Card title="Broski" hint="A 3D character that thinks, reacts and watches your cursor.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Replace the thinking orb with Broski</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled
              ? "Broski takes the orb’s place in every answer, acts out each stage, and stays after the answer finishes."
              : "Answers show the thinking orb."}
          </p>
        </div>
        <Switch
          checked={enabled}
          label="Replace the thinking orb with Broski"
          busy={false}
          onChange={() => setError(setBroskiEnabled(!enabled)
            ? null : "Breadboard could not save this preference on this device.")}
        />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function ChatRailSoundPanel() {
  const enabled = useSyncExternalStore(subscribeChatRailSound, getChatRailSoundEnabled, () => true);
  const [error, setError] = useState<string | null>(null);

  return (
    <Card title="Chat scroll sound" hint="Mechanical clicks as you turn the chat navigation ring.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Play scroll clicks</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled ? "Sound is on for this device." : "The chat navigation ring is silent."}
          </p>
        </div>
        <Switch
          checked={enabled}
          label="Play scroll clicks"
          busy={false}
          onChange={() => setError(setChatRailSoundEnabled(!enabled)
            ? null : "Breadboard could not save this preference on this device.")}
        />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function NotificationSoundPanel() {
  const enabled = useSyncExternalStore(subscribeNotificationSound, getNotificationSoundEnabled, () => true);
  const [error, setError] = useState<string | null>(null);

  return (
    <Card title="Notification sound" hint="A small chime when a new notification arrives.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Play notification chime</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled ? "Sound is on for this device." : "Notifications arrive silently."}
          </p>
        </div>
        <Switch
          checked={enabled}
          label="Play notification chime"
          busy={false}
          onChange={() => setError(setNotificationSoundEnabled(!enabled)
            ? null : "Breadboard could not save this preference on this device.")}
        />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

/**
 * The chime the desktop app opens with.
 *
 * The card is absent rather than disabled outside the desktop shell: in a
 * browser there is no startup screen, so there is no sound to mute and a switch
 * for one would be a switch that does nothing. It is also absent for the first
 * frame everywhere, because whether a shell is there can only be asked once the
 * page is running in one.
 */
function StartupSoundPanel() {
  const [control, setControl] = useState<StartupSoundControl | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const desktop = startupSoundControl();
    if (!desktop) return;
    let active = true;
    void desktop.read().then((current) => {
      if (!active) return;
      setEnabled(current);
      // Shown only once its real state is known, so the switch never appears
      // in a position it is about to leave.
      setControl(() => desktop);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!control) return null;

  async function toggle() {
    if (!control) return;
    const next = !enabled;
    setEnabled(next);
    setBusy(true);
    setError(null);
    const saved = await control.write(next);
    setBusy(false);
    if (saved) return;
    // Nothing was written down, so the next launch would sound exactly as it
    // does now. Put the switch back rather than let it claim otherwise.
    setEnabled(!next);
    setError("Breadboard could not save this preference on this computer.");
  }

  return (
    <Card title="Startup sound" hint="The chime Breadboard opens with.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Play on launch</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled
              ? "A short chime plays as the welcome appears."
              : "Breadboard opens in silence."}
          </p>
        </div>
        <Switch
          checked={enabled}
          label="Play a sound when Breadboard starts"
          busy={busy}
          onChange={() => void toggle()}
        />
      </div>

      {error && (
        <p className="mt-4 text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </Card>
  );
}

/**
 * The tabs a desktop window carries along its caption strip.
 *
 * Like the startup sound, the card is absent rather than disabled outside the
 * desktop shell: a browser has tabs of its own, and a switch for the shell's
 * would be a switch that does nothing. It is on by default; switching it off
 * turns every open tab into a window of its own.
 */
function BrowserNavigationPanel() {
  const [control, setControl] = useState<BrowserNavigationControl | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const desktop = browserNavigationControl();
    if (!desktop) return;
    let active = true;
    void desktop.read().then((current) => {
      if (!active) return;
      setEnabled(current);
      setControl(() => desktop);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!control) return null;

  async function toggle() {
    if (!control) return;
    const next = !enabled;
    setEnabled(next);
    setBusy(true);
    setError(null);
    const saved = await control.write(next);
    setBusy(false);
    if (saved) return;
    setEnabled(!next);
    setError("Breadboard could not save this preference on this computer.");
  }

  return (
    <Card title="Browser navigation" hint="Tabs along the top of the window.">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Browser tabs</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            {enabled
              ? "Open in new tab puts a page in a tab beside this one. Ctrl+T, Ctrl+W and Ctrl+Tab work as they do in a browser."
              : "Every page opens in a window of its own."}
          </p>
        </div>
        <Switch
          checked={enabled}
          label="Show browser tabs along the top of the window"
          busy={busy}
          onChange={() => void toggle()}
        />
      </div>

      {error && (
        <p className="mt-4 text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </Card>
  );
}

// --------------------------------------------------------------- location

type LocationRequestState = "idle" | "checking" | "blocked" | "unavailable";
type LocationPermissionState = "granted" | "denied" | "prompt" | null;

const LOCATION_OFF: CurrentLocationPreference = {
  useForAnswers: false,
  snapshot: null,
  state: "off",
};

function locationAge(capturedAt: string): string {
  const elapsed = Math.max(0, Date.now() - Date.parse(capturedAt));
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"} ago`;
}

function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function LocationPanel() {
  const [preference, setPreference] = useState<CurrentLocationPreference>(LOCATION_OFF);
  const [requestState, setRequestState] = useState<LocationRequestState>("idle");
  const [permissionState, setPermissionState] = useState<LocationPermissionState>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSequence = useRef(0);

  useEffect(() => {
    const refresh = () => {
      const next = getStoredCurrentLocationPreference(window.localStorage);
      setPreference(next);
      if (!next.useForAnswers) setRequestState("idle");
    };
    refresh();
    const unsubscribe = subscribeCurrentLocation(refresh);
    // Freshness changes with time even when storage itself does not.
    const freshnessTimer = window.setInterval(refresh, 60_000);
    return () => {
      requestSequence.current += 1;
      window.clearInterval(freshnessTimer);
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    // The desktop shell answers this question with its own permission handler,
    // which opens geolocation per request on the user's click. Before that
    // click it reports "denied" for a permission nobody has refused, and the
    // card would read Blocked on a machine where location works perfectly.
    if (inDesktopShell()) return;
    if (!("permissions" in navigator) || !navigator.permissions?.query) return;
    let active = true;
    let permission: PermissionStatus | null = null;
    const reflect = () => {
      if (active && permission) {
        setPermissionState(permission.state as LocationPermissionState);
      }
    };
    void navigator.permissions
      .query({ name: "geolocation" as PermissionName })
      .then((status) => {
        if (!active) return;
        permission = status;
        reflect();
        permission.addEventListener("change", reflect);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      permission?.removeEventListener("change", reflect);
    };
  }, []);

  useEffect(() => {
    const snapshot = preference.snapshot;
    if (!preference.useForAnswers || !snapshot || snapshot.label) return;
    let active = true;
    void resolveCurrentLocationLabel(snapshot).then((label) => {
      if (!active || !label) return;
      const latest = getStoredCurrentLocationPreference(window.localStorage);
      if (
        !latest.useForAnswers ||
        !latest.snapshot ||
        latest.snapshot.capturedAt !== snapshot.capturedAt
      ) {
        return;
      }
      const next = writeStoredCurrentLocationPreference(window.localStorage, {
        useForAnswers: true,
        snapshot: { ...latest.snapshot, label },
      });
      setPreference(next);
      announceCurrentLocationChange();
    });
    return () => {
      active = false;
    };
  }, [preference.snapshot, preference.useForAnswers]);

  function storePreference(
    useForAnswers: boolean,
    snapshot: CurrentLocationSnapshot | null,
  ): boolean {
    try {
      const next = writeStoredCurrentLocationPreference(
        window.localStorage,
        { useForAnswers, snapshot },
      );
      setPreference(next);
      announceCurrentLocationChange();
      return true;
    } catch {
      setRequestState("unavailable");
      setError("Breadboard could not save the location preference in this browser.");
      return false;
    }
  }

  async function requestLocation(): Promise<void> {
    const requestId = requestSequence.current + 1;
    requestSequence.current = requestId;
    setRequestState("checking");
    setError(null);

    // Whichever source on this machine can answer: the browser's own
    // geolocation, or the operating system by way of the local server.
    const attempt = await requestCurrentLocationFix();
    if (requestSequence.current !== requestId) return;

    if (!attempt.ok) {
      if (attempt.kind === "blocked") setPermissionState("denied");
      setRequestState(attempt.kind);
      setError(attempt.message);
      return;
    }

    const baseSnapshot = normalizeCurrentLocationSnapshot({
      latitude: attempt.fix.latitude,
      longitude: attempt.fix.longitude,
      capturedAt: new Date().toISOString(),
      accuracyMeters: attempt.fix.accuracyMeters,
      timeZone: deviceTimeZone(),
    });
    if (!baseSnapshot) {
      setRequestState("unavailable");
      setError("Breadboard received a location fix it could not safely use.");
      return;
    }
    const label = await resolveCurrentLocationLabel(baseSnapshot, preference.snapshot);
    if (requestSequence.current !== requestId) return;
    const snapshot = label ? { ...baseSnapshot, label } : baseSnapshot;
    if (!storePreference(true, snapshot)) return;
    // The same coarse fix can improve sunrise/sunset calculations. This does
    // not enable automatic theme mode, and theme consent never enables use of
    // location in answers.
    rememberAppThemeLocation({
      latitude: attempt.fix.latitude,
      longitude: attempt.fix.longitude,
    });
    setPermissionState("granted");
    setRequestState("idle");
    setError(null);
  }

  async function enableLocation() {
    if (!storePreference(true, preference.snapshot)) return;
    if (!(await persistCurrentLocationPreference(true))) {
      storePreference(false, null);
      setError("Breadboard could not save the location preference on this computer.");
      return;
    }
    await requestLocation();
  }

  async function turnOffLocation() {
    requestSequence.current += 1;
    const previous = preference;
    try {
      const next = clearStoredCurrentLocationPreference(window.localStorage);
      setPreference(next);
      announceCurrentLocationChange();
      if (!(await persistCurrentLocationPreference(false))) {
        storePreference(previous.useForAnswers, previous.snapshot);
        setError("Breadboard could not save the location preference on this computer.");
        return;
      }
      setRequestState("idle");
      setError(null);
    } catch {
      setError("Breadboard could not turn off location use in this browser.");
    }
  }

  async function toggleLocation() {
    if (preference.useForAnswers) {
      await turnOffLocation();
    } else {
      await enableLocation();
    }
  }

  const checking = requestState === "checking";
  const displayState = checking
    ? "checking"
    : !preference.useForAnswers
      ? "off"
      : requestState === "blocked" || permissionState === "denied"
        ? "blocked"
        : requestState === "unavailable"
          ? "unavailable"
          : preference.state;
  const status =
    displayState === "checking"
      ? {
          title: "Checking.",
          detail: "Asking this device for an approximate location.",
        }
      : displayState === "available"
        ? {
            title: preference.snapshot?.label ?? "Available",
            detail: preference.snapshot
              ? `Approximate location updated ${locationAge(preference.snapshot.capturedAt)}.`
              : "An approximate location is ready.",
          }
        : displayState === "stale"
          ? {
              title: "Stale",
              detail: "The last location is over 24 hours old. Refresh it before it is used.",
            }
          : displayState === "blocked"
            ? {
                title: "Blocked",
                detail: "Location access is blocked in your browser or system settings.",
              }
            : displayState === "unavailable"
              ? {
                  title: "Location unavailable",
                  detail: "No current approximate location is available to answers.",
                }
              : {
                  title: "Off",
                  detail: "Breadboard is not using this device's location in answers.",
                };

  return (
    <Card
      title="Location"
      hint="Use this device’s location for nearby places and local information. Updates automatically while enabled."
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <p
              className="flex min-w-0 items-center gap-2 text-sm font-medium text-white"
              role="status"
              aria-live="polite"
              aria-busy={checking}
            >
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  displayState === "available"
                    ? "bg-[var(--botanical)]"
                    : displayState === "checking" || displayState === "stale"
                      ? "bg-amber-400"
                      : displayState === "blocked"
                        ? "bg-red-400"
                        : "bg-gray-600"
                }`}
                aria-hidden
              />
              <span className="truncate">{status.title}</span>
            </p>
            {preference.useForAnswers && (
              <button
                type="button"
                aria-label="Refresh location"
                title="Refresh location"
                onClick={() => void requestLocation()}
                disabled={checking}
                className="inline-flex h-5 w-5 items-center justify-center text-gray-500 transition-colors hover:text-[var(--botanical)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--botanical)] disabled:cursor-wait disabled:opacity-50"
              >
                <RefreshCw
                  {...(checking ? loadingIconMotion : {})}
                  className={`h-3.5 w-3.5 ${checking ? "motion-safe:animate-spin" : ""}`}
                  aria-hidden
                />
              </button>
            )}
          </div>
          <p className="mt-0.5 text-xs leading-5 text-gray-500" aria-live="polite">
            {status.detail}
          </p>
        </div>

        <Switch
          checked={preference.useForAnswers}
          label="Keep my current location available to the assistant"
          busy={false}
          onChange={() => void toggleLocation()}
        />
      </div>

      {error && (
        <p className="mt-4 text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </Card>
  );
}

/**
 * The navbar's optional entries.
 *
 * The switch flips immediately and is put back if the request fails, because
 * the alternative — a control that does nothing until the server answers —
 * reads as broken for something this small.
 */
/**
 * Where spaced-repetition questions are delivered.
 *
 * The channel is one per-user choice, made here rather than per garden, because
 * a person has one phone. Which gardens actually ask questions is set from each
 * garden chat's settings icon — the two halves are deliberately separate.
 *
 * A channel that is not linked is shown but disabled: silently accepting a
 * choice that can never deliver is how this feature would most easily appear
 * broken.
 */
function ReviewDeliveryPanel() {
  const [settings, setSettings] = useState<ReviewUserSettings | null>(null);
  const [stats, setStats] = useState<ReviewStats | null>(null);
  const [available, setAvailable] = useState<{ whatsapp: boolean; telegram: boolean }>({
    whatsapp: false,
    telegram: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback((payload: {
    settings: ReviewUserSettings;
    stats: ReviewStats;
    available: { whatsapp: boolean; telegram: boolean };
  }) => {
    setSettings(payload.settings);
    setStats(payload.stats);
    setAvailable(payload.available);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/review/settings");
        if (!response.ok) return;
        const payload = await response.json();
        if (!cancelled) apply(payload);
      } catch {
        // A profile page that cannot reach the endpoint still renders; the
        // panel simply stays in its loading state rather than erroring loudly.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apply]);

  async function patch(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/review/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("Could not save that.");
      apply(await response.json());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save that.");
    } finally {
      setBusy(false);
    }
  }

  const channels: Array<{ value: ReviewChannel; label: string; enabled: boolean; note: string }> = [
    { value: "off", label: "Off", enabled: true, note: "No questions are sent." },
    {
      value: "whatsapp",
      label: "WhatsApp",
      enabled: available.whatsapp,
      note: available.whatsapp ? "Sent to your most recent chat." : "Link WhatsApp first.",
    },
    {
      value: "telegram",
      label: "Telegram",
      enabled: available.telegram,
      note: available.telegram ? "Sent to your most recent chat." : "Link Telegram first.",
    },
  ];

  return (
    <Card
      title="Review delivery"
      hint="Review questions from your gardens, sent to your phone when they’re due."
    >
      {error ? <p className="mb-2 text-xs text-[#a45f56]">{error}</p> : null}
      {settings === null ? (
        <p className="text-xs text-gray-500">Loading.</p>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-2">
            {channels.map((channel) => {
              const active = settings.channel === channel.value;
              return (
                <button
                  key={channel.value}
                  type="button"
                  disabled={busy || !channel.enabled}
                  onClick={() => void patch({ channel: channel.value })}
                  className={`neu-button rounded-xl border px-3 py-2 text-left transition disabled:opacity-40 ${
                    active
                      ? "border-[var(--botanical)] bg-[var(--paper-raised)]"
                      : "border-gray-800"
                  }`}
                >
                  <span className="block text-xs font-medium text-gray-200">{channel.label}</span>
                  <span className="mt-0.5 block text-[10px] leading-snug text-gray-500">
                    {channel.note}
                  </span>
                </button>
              );
            })}
          </div>

          <div>
            <div className="flex items-center justify-between text-xs text-gray-400">
              <span>Questions per day</span>
              <span className="text-gray-200">{settings.dailyLimit}</span>
            </div>
            <input
              type="range"
              min={1}
              max={50}
              aria-label="Review questions per day"
              value={settings.dailyLimit}
              disabled={busy}
              onChange={(event) => void patch({ dailyLimit: Number(event.target.value) })}
              className="mt-1 w-full"
            />
          </div>

          <div>
            <div className="flex items-center justify-between text-xs text-gray-400">
              <span>Start sending from</span>
              <span className="text-gray-200">
                {String(settings.sendHour).padStart(2, "0")}:00
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={23}
              aria-label="Review start sending hour"
              value={settings.sendHour}
              disabled={busy}
              onChange={(event) => void patch({ sendHour: Number(event.target.value) })}
              className="mt-1 w-full"
            />
            <p className="mt-1 text-[11px] text-gray-600">
              One question at a time. The next arrives once you answer the last, until
              the day&rsquo;s limit is reached.
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between text-xs text-gray-400">
              <span>Target recall</span>
              <span className="text-gray-200">
                {Math.round(settings.desiredRetention * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={70}
              max={97}
              aria-label="Review target recall percentage"
              value={Math.round(settings.desiredRetention * 100)}
              disabled={busy}
              onChange={(event) =>
                void patch({ desiredRetention: Number(event.target.value) / 100 })
              }
              className="mt-1 w-full"
            />
            <p className="mt-1 text-[11px] text-gray-600">
              Higher targets mean more frequent reviews.
            </p>
          </div>

          {stats && stats.total > 0 ? (
            <p className="text-[11px] text-gray-600">
              {formatCount(stats.total)} card{stats.total === 1 ? "" : "s"} across your
              gardens, {formatCount(stats.due)} due now
              {stats.retention30d !== null
                ? ` · ${Math.round(stats.retention30d * 100)}% recalled over 30 days`
                : ""}
              .
            </p>
          ) : (
            <p className="text-[11px] text-gray-600">
              No review questions yet. Create them in a garden&rsquo;s chat settings.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

/** The cap the store enforces on the free-text note, shown as a counter. */
const ABOUT_MAX_LENGTH = 1_500;

/**
 * Who you are, in one card.
 *
 * The account has only ever had a username, and a username is a handle: the
 * blank chat was greeting people as "kuzeyata" because that is all it had.
 * Everything set here travels into every turn's `# user_identity` block, so the
 * assistant addresses a person rather than a login.
 *
 * The name and the nickname used to live in two cards side by side, which left
 * the obvious question — which one am I actually called? — answered in neither.
 * They are one form now, and the sentence at the top of the card answers it out
 * loud: the nickname wins, then the first name, then the username. Nothing here
 * is inferred, so nothing here needs confirming: it is what they typed about
 * themselves.
 */
function IdentityPanel({
  initial,
}: {
  initial: {
    firstName: string;
    lastName: string;
    nickname: string;
    occupation: string;
    about: string;
    username: string;
  };
}) {
  const router = useRouter();
  const [firstName, setFirstName] = useState(initial.firstName);
  const [lastName, setLastName] = useState(initial.lastName);
  const [nickname, setNickname] = useState(initial.nickname);
  const [occupation, setOccupation] = useState(initial.occupation);
  const [about, setAbout] = useState(initial.about);
  const [saved, setSaved] = useState({
    firstName: initial.firstName,
    lastName: initial.lastName,
    nickname: initial.nickname,
    occupation: initial.occupation,
    about: initial.about,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const dirty =
    firstName !== saved.firstName ||
    lastName !== saved.lastName ||
    nickname !== saved.nickname ||
    occupation !== saved.occupation ||
    about !== saved.about;

  // What the greeting will actually say once this is saved, worked out here
  // rather than described in prose: the precedence is the part people need to
  // see, and a sentence about it is not the same as seeing it. Both fields are
  // local state now, so it follows along as they type.
  const trimmedNickname = nickname.trim();
  const trimmedFirstName = firstName.trim();
  const greetingName = trimmedNickname || trimmedFirstName || initial.username;

  async function save() {
    setBusy(true);
    setError(null);
    setConfirmed(false);
    try {
      const response = await fetch("/api/profile/identity", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ firstName, lastName, nickname, occupation, about }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        identity?: {
          firstName: string;
          lastName: string;
          nickname: string;
          occupation: string;
          about: string;
        };
        error?: string;
      };
      if (!response.ok || !data.identity) throw new Error(data.error || "Could not save this");
      // The stored values are the normalized ones, so the fields show what the
      // assistant will actually be told rather than what was typed.
      setFirstName(data.identity.firstName);
      setLastName(data.identity.lastName);
      setNickname(data.identity.nickname);
      setOccupation(data.identity.occupation);
      setAbout(data.identity.about);
      setSaved({
        firstName: data.identity.firstName,
        lastName: data.identity.lastName,
        nickname: data.identity.nickname,
        occupation: data.identity.occupation,
        about: data.identity.about,
      });
      setConfirmed(true);
      // The heading at the top of this page is server-rendered from the same
      // row, so it only catches up on a refetch.
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this");
    } finally {
      setBusy(false);
    }
  }

  function touch(apply: () => void) {
    apply();
    setConfirmed(false);
  }

  return (
    <Card
      title="About you"
      hint={`Breadboard will call you ${greetingName}. These optional details help personalize every chat.`}
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !busy) void save();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-gray-500">Nickname</span>
            <input
              type="text"
              value={nickname}
              maxLength={60}
              autoComplete="nickname"
              placeholder="What should breadboard call you?"
              onChange={(event) => touch(() => setNickname(event.target.value))}
              className="w-full rounded-lg border border-gray-800 bg-gray-900/70 px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-gray-600 focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-gray-500">Occupation</span>
            <input
              type="text"
              value={occupation}
              maxLength={120}
              autoComplete="organization-title"
              placeholder="Small-batch home sourdough baker"
              onChange={(event) => touch(() => setOccupation(event.target.value))}
              className="w-full rounded-lg border border-gray-800 bg-gray-900/70 px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-gray-600 focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-gray-500">First name</span>
            <input
              type="text"
              value={firstName}
              maxLength={60}
              autoComplete="given-name"
              placeholder="Nikola"
              onChange={(event) => touch(() => setFirstName(event.target.value))}
              className="w-full rounded-lg border border-gray-800 bg-gray-900/70 px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-gray-600 focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-gray-500">Surname</span>
            <input
              type="text"
              value={lastName}
              maxLength={60}
              autoComplete="family-name"
              placeholder="Tesla (optional)"
              onChange={(event) => touch(() => setLastName(event.target.value))}
              className="w-full rounded-lg border border-gray-800 bg-gray-900/70 px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-gray-600 focus:outline-none"
            />
          </label>
        </div>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-gray-500">More about you</span>
          <textarea
            value={about}
            rows={4}
            maxLength={ABOUT_MAX_LENGTH}
            placeholder="Interests, values, or preferences to keep in mind"
            onChange={(event) => touch(() => setAbout(event.target.value))}
            className="w-full resize-y rounded-lg border border-gray-800 bg-gray-900/70 px-3 py-2 text-sm leading-relaxed text-white placeholder:text-gray-600 focus:border-gray-600 focus:outline-none"
          />
        </label>
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-xs text-gray-600">
            Name used in replies: nickname, first name, or username, in that order.{" "}
            {about.length > 0 && `${about.length} of ${ABOUT_MAX_LENGTH} characters. `}
          </p>
          <button
            type="submit"
            disabled={!dirty || busy}
            className="neu-button shrink-0 rounded-lg border border-gray-800 px-3.5 py-2 text-sm text-gray-300 transition-colors hover:border-gray-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? "Saving." : "Save"}
          </button>
        </div>
        {error && <p className="text-xs text-red-400">{error}</p>}
        {!error && confirmed && !dirty && <p className="text-xs text-gray-500">Saved.</p>}
      </form>
    </Card>
  );
}

function GoogleImageGenerationPanel() {
  return (
    <Card
      title="Google Image Generation"
      hint="Gemini is the fallback when ChatGPT image generation is unavailable."
    >
      <p className="text-sm leading-relaxed text-gray-500">
        Breadboard uses the image model from your connected Google Gemini subscription.
        No separate API key is needed. Manage your Google account in Subscriptions.
      </p>
    </Card>
  );
}

function NavbarPanel({
  initial,
  initialFlowers,
  onFlowersChange,
}: {
  initial: NavbarShortcuts;
  initialFlowers: boolean;
  onFlowersChange: (showFlowers: boolean) => void;
}) {
  const router = useRouter();
  const [shortcuts, setShortcuts] = useState(initial);
  const [flowers, setFlowers] = useState(initialFlowers);
  const [busy, setBusy] = useState<keyof NavbarShortcuts | "flowers" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(key: keyof NavbarShortcuts) {
    const previous = shortcuts;
    const optimistic = { ...shortcuts, [key]: !shortcuts[key] };
    setShortcuts(optimistic);
    setBusy(key);
    setError(null);

    try {
      const response = await fetch("/api/profile/navbar-shortcuts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [key]: optimistic[key] }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        shortcuts?: NavbarShortcuts;
        error?: string;
      };
      if (!response.ok || !data.shortcuts) {
        throw new Error(data.error || "Could not save the change");
      }
      setShortcuts(data.shortcuts);
      // The navbar is rendered on the server from this setting, so the
      // dashboard has to be re-fetched rather than served from the router cache.
      router.refresh();
    } catch (cause) {
      setShortcuts(previous);
      setError(cause instanceof Error ? cause.message : "Could not save the change");
    } finally {
      setBusy(null);
    }
  }

  async function toggleFlowers() {
    const previous = flowers;
    const optimistic = !flowers;
    setFlowers(optimistic);
    onFlowersChange(optimistic);
    setBusy("flowers");
    setError(null);

    try {
      const response = await fetch("/api/profile/navbar-shortcuts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flowers: optimistic }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        flowers?: boolean;
        error?: string;
      };
      if (!response.ok || typeof data.flowers !== "boolean") {
        throw new Error(data.error || "Could not save the change");
      }
      setFlowers(data.flowers);
      onFlowersChange(data.flowers);
      router.refresh();
    } catch (cause) {
      setFlowers(previous);
      onFlowersChange(previous);
      setError(cause instanceof Error ? cause.message : "Could not save the change");
    } finally {
      setBusy(null);
    }
  }

  const visibleShortcuts = NAVBAR_SHORTCUTS.filter((shortcut) => shortcut.key !== "browser" && shortcut.key !== "workTimer");
  const on = visibleShortcuts.filter((shortcut) => shortcuts[shortcut.key]).length;

  return (
    <Card
      title="Navigation bar"
      hint={
        on === 0
          ? "Choose which shortcuts appear in the navigation bar."
          : `${on} of ${visibleShortcuts.length} shortcuts shown.`
      }
    >
      <div className="mb-4 flex items-start justify-between gap-4 border-b border-gray-800 pb-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">Flowers</p>
          <p className="mt-0.5 text-xs leading-5 text-gray-500">
            Show flowers in the grass along the top bar.
          </p>
        </div>
        <Switch
          checked={flowers}
          label="Show flowers in the navigation bar"
          busy={busy !== null}
          onChange={() => void toggleFlowers()}
        />
      </div>

      <ul className="space-y-3">
        {visibleShortcuts.map((shortcut) => (
          <li key={shortcut.key} className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              {/* The switch itself already says whether the seat is taken, so
                  the row carries no second badge repeating it. A seat that is a
                  control rather than a link has nowhere to send you, so its
                  name is plain text. */}
              <div className="flex items-center gap-2">
                {shortcut.href ? (
                  <a
                    href={shortcut.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm font-medium text-white transition-colors hover:text-[var(--botanical)]"
                  >
                    {shortcut.label}
                  </a>
                ) : (
                  <span className="text-sm font-medium text-white">{shortcut.label}</span>
                )}
              </div>
              <p className="mt-0.5 text-xs leading-5 text-gray-500">{shortcut.description}</p>
            </div>
            <Switch
              checked={shortcuts[shortcut.key]}
              label={`Show ${shortcut.label} in the navigation bar`}
              busy={busy !== null}
              onChange={() => void toggle(shortcut.key)}
            />
          </li>
        ))}
      </ul>

      {error && <p className="mt-3 text-xs text-red-400">{error}</p>}
    </Card>
  );
}

// ------------------------------------------------------------------- sign in

function StartupPasswordPanel({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/assistant-preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ switches: { askPasswordAtStartup: !enabled } }),
      });
      if (!response.ok) throw new Error("save failed");
      setEnabled(!enabled);
    } catch {
      setError("Could not save. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Sign in">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm font-medium text-white">Ask for password at startup</p>
        <Switch checked={enabled} label="Ask for password at startup" busy={busy} onChange={toggle} />
      </div>
      {error && <p className="mt-4 text-xs text-red-400" role="alert">{error}</p>}
    </Card>
  );
}

function ModelPanel({ cost }: { cost: ProfileCost }) {
  const max = cost.models.reduce((best, entry) => Math.max(best, entry.replies), 0);
  const compression = cost.compression;
  const saved = compression.savedTokens > 0;

  return (
    <Card
      title="Models you use"
      hint={
        cost.models.length === 0
          ? "No model usage recorded yet."
          : `${cost.models.length} model${cost.models.length === 1 ? "" : "s"} across ${formatCount(
              cost.models.reduce((sum, entry) => sum + entry.replies, 0),
            )} replies.`
      }
    >
      <div className={`grid gap-3 ${saved ? "grid-cols-3" : "grid-cols-2"}`}>
        <Stat
          value={cost.totalTokens === 0 ? "—" : formatUsd(cost.totalUsd)}
          label="Estimated list price"
          hint={
            cost.totalTokens === 0
              ? "No estimate available"
              : `All ${formatCompact(cost.totalTokens)} tokens priced`
          }
        />
        <Stat
          value={formatCompact(cost.outputTokens)}
          label="Response tokens"
          hint="Text generated in replies"
        />
        {saved && (
          <Stat
            value={
              compression.savedUsd > 0
                ? formatUsd(compression.savedUsd)
                : formatCompact(compression.savedTokens)
            }
            label="Saved by compression"
            hint={`${formatCompact(compression.savedTokens)} tokens of tool output never sent`}
          />
        )}
      </div>

      {cost.models.length > 0 && (
        <div className="mt-5 space-y-2">
          {cost.models.slice(0, 6).map((entry) => (
            <Bar
              key={entry.model}
              label={entry.label}
              value={formatCount(entry.replies)}
              share={max === 0 ? 0 : entry.replies / max}
              meta={
                entry.costUsd === null
                  ? "unpriced"
                  : entry.costUsd > 0
                    ? `${entry.estimated ? "est. " : ""}${formatUsd(entry.costUsd)}`
                    : undefined
              }
            />
          ))}
        </div>
      )}
    </Card>
  );
}

// -------------------------------------------------------------- reliability

function ReliabilityPanel({ reliability }: { reliability: ProfileReliability }) {
  const broken = reliability.failed + reliability.aborted;
  const rate =
    reliability.terminalReplies === 0
      ? 0
      : (broken / reliability.terminalReplies) * 100;

  return (
    <Card
      title="Unfinished replies"
      hint={
        reliability.terminalReplies === 0
          ? "No replies yet."
          : broken === 0
            ? `${formatCount(reliability.completed)} replies, none of which failed.`
            : `${rate < 0.1 ? "<0.1" : rate.toFixed(1)}% of replies failed or were stopped.`
      }
    >
      <div className="grid grid-cols-3 gap-3">
        <Stat value={formatCompact(reliability.completed)} label="Answered" />
        <Stat value={formatCompact(reliability.failed)} label="Failed" />
        <Stat value={formatCompact(reliability.aborted)} label="Stopped" />
      </div>

      {reliability.topErrors.length > 0 && (
        <>
          <h3 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-gray-600">
            What went wrong
          </h3>
          <ul className="space-y-1.5">
            {reliability.topErrors.map((entry) => (
              <li
                key={entry.error}
                className="flex items-center justify-between gap-3 text-xs"
              >
                <code className="min-w-0 truncate font-mono text-gray-400">
                  {entry.error}
                </code>
                <span className="shrink-0 tabular-nums text-gray-600">
                  {formatCount(entry.count)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      <p className="mt-4 text-xs leading-5 text-gray-600">
        {reliability.worstAgent
          ? `${reliability.worstAgent.label}: ${formatCount(reliability.worstAgent.failed)} of ${formatCount(reliability.worstAgent.runs)} tasks did not finish.`
          : "No agent run has failed."}
        {reliability.lastFailureAt && (
          <> Last failure {relativeTime(reliability.lastFailureAt)}.</>
        )}
      </p>
    </Card>
  );
}

// ------------------------------------------------------------------ latency

function LatencyPanel({ latency }: { latency: ProfileLatency }) {
  if (latency.measured === 0) {
    return (
      <Card title="Response time" hint="No response times recorded yet.">
        <p className="text-xs text-gray-600">
          Response times will appear here after a measured reply.
        </p>
      </Card>
    );
  }

  return (
    <Card
      title="Response time"
      hint={`Across ${formatCount(latency.measured)} timed replies. Half came back inside ${formatShortDuration(latency.medianMs)}.`}
    >
      <div className="grid grid-cols-2 gap-3">
        <Stat value={formatShortDuration(latency.medianMs)} label="Typical reply" />
        <Stat
          value={formatShortDuration(latency.p90Ms)}
          label="Slow reply"
          hint="Nine in ten are faster than this"
        />
      </div>
      <p className="mt-3 text-xs leading-5 text-gray-600">
        Fastest: {formatShortDuration(latency.fastestMs)}. Longest: {formatShortDuration(latency.slowestMs)}.
      </p>
    </Card>
  );
}

// ------------------------------------------------------------------- memory

function MemoryPanel({ memory }: { memory: ProfileMemory }) {
  const total = memory.kinds.reduce((sum, entry) => sum + entry.count, 0);
  const max = memory.kinds.reduce((best, entry) => Math.max(best, entry.count), 0);

  return (
    <Card
      title="Saved memory"
      hint={
        total === 0
          ? "No saved memories yet."
          : `${formatCount(memory.confirmed)} confirmed, ${formatCount(memory.candidate)} unconfirmed.`
      }
    >
      {total === 0 ? (
        <p className="text-xs text-gray-600">
          View or delete remembered details in Settings → Memory.
        </p>
      ) : (
        <>
          <div className="space-y-2">
            {memory.kinds.map((entry) => (
              <Bar
                key={entry.kind}
                label={entry.label}
                value={formatCount(entry.count)}
                share={max === 0 ? 0 : entry.count / max}
              />
            ))}
          </div>
          <p className="mt-4 text-xs leading-5 text-gray-600">
            {memory.superseded > 0
              ? `${formatCount(memory.superseded)} entr${memory.superseded === 1 ? "y has" : "ies have"} been retired. Manage saved memories in Settings → Memory.`
              : "Manage saved memories in Settings → Memory."}
          </p>
        </>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ phrases

function PhrasePanel({ phrases }: { phrases: ProfilePhrases }) {
  const max = phrases.items.reduce((best, entry) => Math.max(best, entry.count), 0);
  const promptLabel = `${formatCount(phrases.analyzedPrompts)} prompt${phrases.analyzedPrompts === 1 ? "" : "s"}`;

  return (
    <Card
      title="Most used phrases"
      hint={
        phrases.analyzedPrompts === 0
          ? "No prompts to read yet."
          : phrases.items.length === 0
            ? `Across ${promptLabel}. A phrase appears after you use it in at least two prompts.`
            : `Repeated two- and three-word phrases across ${phrases.truncated ? `your most recent ${promptLabel}` : promptLabel}.`
      }
    >
      {phrases.items.length === 0 ? (
        <p className="text-xs text-gray-600">
          Your recurring language will show up here as you keep writing.
        </p>
      ) : (
        <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
          {phrases.items.map((entry) => (
            <Bar
              key={entry.phrase}
              label={entry.phrase}
              value={`${formatCount(entry.count)} prompt${entry.count === 1 ? "" : "s"}`}
              share={max === 0 ? 0 : entry.count / max}
            />
          ))}
        </div>
      )}
    </Card>
  );
}

// -------------------------------------------------------------- audit feed

const AUDIT_LABELS: Record<AuditEntry["kind"], string> = {
  agent_run: "Agent",
  artifact: "Artifact",
  memory: "Memory",
  scheduled_chat: "Schedule",
};

function statusColor(status: AuditEntry["status"]): string {
  if (status === "failed") return "bg-red-400";
  if (status === "pending") return "bg-amber-400";
  return "bg-[var(--botanical)]";
}

/**
 * One chronological strip of everything Breadboard did without being watched.
 *
 * Agent runs, artifacts, memories and scheduled chats each already have a home
 * elsewhere; what none of those places can answer is what happened *lately*,
 * because that question crosses all four tables at once.
 */
function AuditFeed({ entries }: { entries: AuditEntry[] }) {
  return (
    <Card
      title="Recent activity"
      hint="Agent tasks, files, memories, and scheduled chats, newest first."
      className="mt-4"
    >
      {entries.length === 0 ? (
        <p className="text-xs text-gray-600">
          No background activity yet.
        </p>
      ) : (
        <ul className="space-y-2.5">
          {entries.map((entry, index) => (
            <li
              key={`${entry.kind}-${entry.at}-${index}`}
              className="flex items-start gap-3 text-xs"
            >
              <span
                className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${statusColor(entry.status)}`}
                aria-hidden
              />
              <span className="w-16 shrink-0 pt-px text-[11px] uppercase tracking-wide text-gray-600">
                {AUDIT_LABELS[entry.kind]}
              </span>
              <span className="min-w-0 flex-1">
                {entry.href ? (
                  <Link
                    href={entry.href}
                    className="text-gray-300 transition-colors hover:text-white"
                  >
                    {entry.title}
                  </Link>
                ) : (
                  <span className="text-gray-300">{entry.title}</span>
                )}
                {entry.detail && (
                  <span className="ml-2 text-gray-600">{entry.detail}</span>
                )}
              </span>
              <span className="shrink-0 tabular-nums text-gray-600">
                {relativeTime(entry.at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------- page

/**
 * Saves a zip of the shell's redacted diagnostics, logs and crash dumps for a
 * bug report. Desktop only: a browser cannot reach the shell's logs.
 */
function ExportDiagnosticsButton() {
  const [control, setControl] = useState<BreadboardDiagnosticsControl | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      const desktop = breadboardDiagnosticsControl();
      if (active && desktop) setControl(() => desktop);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!control) return null;

  async function exportBundle() {
    if (!control || busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const saved = await control.exportBundle();
      if (saved) setStatus({ ok: true, text: `Saved ${saved}` });
    } catch {
      setStatus({ ok: false, text: "Export failed. Check the Breadboard logs and try again." });
    } finally {
      setBusy(false);
    }
  }

  async function showCrashReports() {
    if (!control?.openCrashReports) return;
    setStatus(null);
    if (!await control.openCrashReports().catch(() => false)) {
      setStatus({ ok: false, text: "Couldn’t open the crash reports folder. Try Export diagnostics." });
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap justify-end gap-2">
        {control.openCrashReports && (
          <button
            type="button"
            onClick={() => void showCrashReports()}
            title="Open local crash reports. Export diagnostics includes the original dumps."
            className="neu-button flex items-center gap-1.5 rounded-lg border border-gray-800 px-3.5 py-2 text-sm text-gray-400 transition-colors hover:border-gray-600 hover:text-white"
          >
            <FolderOpen className="h-4 w-4 shrink-0" aria-hidden />
            Crash reports
          </button>
        )}
        <button
          type="button"
          onClick={() => void exportBundle()}
          disabled={busy}
          aria-busy={busy}
          title="Save a local ZIP with logs, crash reports, dumps and Runtime status. Dumps may contain private memory. Review before sharing."
          className="neu-button flex items-center gap-1.5 rounded-lg border border-gray-800 px-3.5 py-2 text-sm text-gray-400 transition-colors hover:border-gray-600 hover:text-white disabled:cursor-wait disabled:opacity-60"
        >
          <FileArchive className="h-4 w-4 shrink-0" aria-hidden />
          <span aria-live="polite">{busy ? "Exporting." : "Export diagnostics"}</span>
        </button>
      </div>
      {status && (
        <p
          className={`max-w-56 break-all text-right text-xs ${status.ok ? "text-gray-500" : "text-red-400"}`}
          role={status.ok ? "status" : "alert"}
        >
          {status.text}
        </p>
      )}
    </div>
  );
}

/**
 * Restarts the complete desktop product. It is intentionally absent in an
 * ordinary browser, where reloading this page would leave every service alive
 * and would not honor what the control says.
 */
function RestartBreadboardButton() {
  const [control, setControl] = useState<BreadboardRestartControl | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      const desktop = breadboardRestartControl();
      if (active && desktop) setControl(() => desktop);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!control) return null;

  async function restart() {
    if (!control || busy) return;
    if (
      !window.confirm(
        "Restart Breadboard? Any work that is still running will be stopped.",
      )
    ) {
      return;
    }

    setBusy(true);
    setError(null);
    const accepted = await control.restart();
    if (accepted) return;
    setBusy(false);
    setError("Restart failed. Check the Breadboard logs and try again.");
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => void restart()}
        disabled={busy}
        aria-busy={busy}
        title="Restart Breadboard. Development launches rebuild before restarting."
        className="neu-button flex items-center gap-1.5 rounded-lg border border-gray-800 px-3.5 py-2 text-sm text-gray-400 transition-colors hover:border-gray-600 hover:text-white disabled:cursor-wait disabled:opacity-60"
      >
        <RefreshCw
          {...(busy ? loadingIconMotion : {})}
          className={`h-4 w-4 shrink-0 ${busy ? "motion-safe:animate-spin" : ""}`}
          aria-hidden
        />
        <span aria-live="polite">{busy ? "Restarting." : "Restart Breadboard"}</span>
      </button>
      {error && (
        <p className="max-w-56 text-right text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * A garden needs more than a single ranking number: activity volume, the
 * number of separate chats, measured generation time, and recency answer
 * different questions. The progress bar remains the quick comparison while
 * the compact second line carries that context without becoming a table.
 */
function GardenRow({
  garden,
  share,
}: {
  garden: GardenUse;
  share: number;
}) {
  const conversationLabel = garden.conversations === 1 ? "chat" : "chats";

  return (
    <div className="rounded-xl border border-gray-800 px-3 py-2.5">
      <div className="flex min-w-0 items-baseline justify-between gap-3 text-xs">
        <Link
          href={`/gardens/${garden.slug}`}
          className="truncate font-medium text-gray-200 transition-colors hover:text-white"
        >
          {garden.name}
        </Link>
        <span className="shrink-0 tabular-nums text-gray-300">
          {formatCount(garden.prompts)}
          <span className="ml-1 font-normal text-gray-600">prompts</span>
        </span>
      </div>

      <div className="neu-progress-track mt-2 h-1.5 overflow-hidden rounded-full" aria-hidden>
        <span
          className="block h-full rounded-full"
          style={{
            width: `${Math.max(2, Math.round(share * 100))}%`,
            background: "var(--botanical)",
          }}
        />
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-600">
        <span>
          <span className="tabular-nums text-gray-400">{formatCount(garden.conversations)}</span>{" "}
          {conversationLabel}
        </span>
        <span>
          <span className="tabular-nums text-gray-400">
            {garden.thinkingMs > 0 ? formatDuration(garden.thinkingMs) : "—"}
          </span>{" "}
          AI time
        </span>
        {garden.lastPromptAt && <span>Active {relativeTime(garden.lastPromptAt)}</span>}
      </div>
    </div>
  );
}

export default function ProfileClient({
  stats,
  returnTo,
  initialThoughtTopologyAutoUpdate = true,
  initialWebPdfCleanup = true,
  initialIntermediateResponses = true,
  initialHeadlessTerminals = true,
  initialSteerOnSend = false,
  initialAskPasswordAtStartup = true,
  initialClapAction,
  initialSnapAction,
  clapActionUserId,
  initialShortcuts,
  initialNavbarFlowers,
  contacts,
  contactTotal,
  syncedCalendars,
  calendarVaultConfigured,
}: {
  /** The linked Crumbs account. Its photo and name are Breadboard's own. */
  stats: ProfileStats;
  returnTo?: string;
  initialThoughtTopologyAutoUpdate?: boolean;
  initialWebPdfCleanup?: boolean;
  initialIntermediateResponses?: boolean;
  initialHeadlessTerminals?: boolean;
  initialSteerOnSend?: boolean;
  initialAskPasswordAtStartup?: boolean;
  initialClapAction: ClapActionSettings;
  initialSnapAction: ClapActionSettings;
  clapActionUserId: string;
  initialShortcuts: NavbarShortcuts;
  initialNavbarFlowers: boolean;
  contacts: Contact[];
  contactTotal: number;
  syncedCalendars: CalendarCollection[];
  calendarVaultConfigured: boolean;
}) {
  const { account, totals, streaks, habit, surfaces, gardens, artifactKinds, agents } = stats;
  const [showNavbarFlowers, setShowNavbarFlowers] = useState(initialNavbarFlowers);
  const sections = useRef<HTMLElement>(null);
  useTabLifecycle({
    protectControls: true,
    snapshot() {
      if (!sections.current || !/^\d+$/.test(clapActionUserId) ||
          !["/profile", "/settings"].includes(location.pathname)) return null;
      const blocks = Array.from(sections.current.children);
      const index = blocks.findIndex(block => block.getBoundingClientRect().bottom > 0);
      if (index < 0) return null;
      return {
        version: 1, revision: `settings:${clapActionUserId}:${blocks.length}`, panel: "settings",
        anchor: String(index), offset: blocks[index].getBoundingClientRect().top,
      };
    },
    restore(record) {
      if (record.panel !== "settings" || !record.anchor || !/^\d+$/.test(record.anchor) || record.offset == null) return false;
      const block = sections.current?.children[Number(record.anchor)];
      if (!block) return false;
      window.scrollBy({ top: block.getBoundingClientRect().top - record.offset, behavior: "instant" });
      return true;
    },
  });

  const surfaceMax = surfaces.reduce((best, entry) => Math.max(best, entry.count), 0);
  const gardenMax = gardens.reduce((best, entry) => Math.max(best, entry.prompts), 0);
  const artifactMax = artifactKinds.reduce((best, entry) => Math.max(best, entry.count), 0);
  const agentMax = agents.reduce((best, entry) => Math.max(best, entry.runs), 0);


  return (
    <div data-hide-scrollbars className="flex min-h-screen flex-col bg-[var(--paper-bg)] text-white">
      <header className="breadboard-flower-navbar relative flex shrink-0 items-center justify-between gap-2 border-b border-gray-800 px-3 py-3.5 sm:gap-4 sm:px-6">
        <NavbarFlowerWind showFlowers={showNavbarFlowers} />
        <NavbarPath heading backFallback={<BackLink iconOnly fallbackHref="/new-tab" fallbackLabel="Back to home" />} />
        <SettingsSectionNav active="/settings" returnTo={returnTo} />
      </header>

      <main ref={sections} className="mx-auto w-full max-w-5xl flex-1 px-6 py-8">
        {/* ------------------------------------------------------ app actions */}
        {/* No profile here: the Crumbs account below is the one profile. */}
        <section className="neu-surface-raised flex flex-wrap items-center justify-end gap-5 rounded-2xl border border-gray-800 p-4">
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ExportDiagnosticsButton />
            <RestartBreadboardButton />
            <SignOutButton
              className="neu-button flex items-center gap-1.5 rounded-lg border border-gray-800 px-3.5 py-2 text-sm text-gray-400 transition-colors hover:border-gray-600 hover:text-white"
            >
              <svg
                className="h-4 w-4 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d="M10 4H5.5A1.5 1.5 0 0 0 4 5.5v13A1.5 1.5 0 0 0 5.5 20H10" />
                <path d="M14.5 8.5 18 12l-3.5 3.5M9 12h9" />
              </svg>
              Sign out
            </SignOutButton>
          </div>
        </section>

        <MemorySaverPanel />

        {/* --------------------------------------------------- crumbs account */}
        <div id="crumbs" className="mt-4 scroll-mt-6">
          <Card title="Crumbs account">
            <CrumbsAccountSection />
          </Card>
        </div>

        {/* ---------------------------------------------- optional components */}
        <OptionalComponentsSection />

        {/* ----------------------------------------------------- about you */}
        <div className="mt-4">
          <IdentityPanel
            initial={{
              firstName: account.firstName,
              lastName: account.lastName,
              nickname: account.nickname,
              occupation: account.occupation,
              about: account.about,
              username: account.username,
            }}
          />
        </div>

        {/* --------------------------------------------------------- totals */}
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Stat value={formatCompact(totals.prompts)} label="Prompts written" />
          <Stat value={formatCompact(totals.conversations)} label="Conversations" />
          <Stat value={formatCompact(totals.gardens)} label="Gardens" />
          <Stat value={formatCompact(totals.artifacts)} label="Artifacts made" />
          <Stat value={formatCompact(totals.agentRuns)} label="Agent runs" />
          <Stat
            value={formatCompact(streaks.daysActive)}
            label="Days used"
            hint={
              account.daysSinceJoined > 0
                ? `${Math.round((streaks.daysActive / (account.daysSinceJoined + 1)) * 100)}% of the account's life`
                : undefined
            }
          />
        </div>

        {/* ------------------------------------------------------- activity */}
        <div className="mt-4">
          <Card
            title={`Last ${stats.activityWeeks} weeks`}
            hint={
              streaks.busiestDay
                ? `Longest run: ${streaks.longestStreak} day${streaks.longestStreak === 1 ? "" : "s"} · Current: ${streaks.currentStreak} · Busiest day: ${formatShortDate(streaks.busiestDay.date)} with ${streaks.busiestDay.count} prompts`
                : "Nothing here yet — the grid fills in as you use breadboard."
            }
          >
            <ActivityGrid days={stats.activity} weeks={stats.activityWeeks} />
          </Card>
        </div>

        {/* -------------------------------------------- rhythm and surfaces */}
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <Card
            title="When you work"
            hint={
              habit.peakHour === null
                ? "No prompts to read a rhythm from yet."
                : `Your busiest hour is ${hourLabel(habit.peakHour)}.`
            }
          >
            <HourHistogram hours={habit.hours} />
            <WeekdayHistogram weekdays={habit.weekdays} />
          </Card>

          <Card
            title="Where you work"
            hint="Prompts by location and your most active Gardens."
          >
            {surfaces.length === 0 ? (
              <p className="text-xs text-gray-600">No prompts yet.</p>
            ) : (
              <div className="space-y-2">
                {surfaces.map((entry) => (
                  <Bar
                    key={entry.surface}
                    label={entry.label}
                    value={formatCount(entry.count)}
                    share={surfaceMax === 0 ? 0 : entry.count / surfaceMax}
                  />
                ))}
              </div>
            )}

            {gardens.length > 0 && (
              <>
                <h3 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-gray-600">
                  Busiest gardens
                </h3>
                <div className="space-y-2.5">
                  {gardens.map((garden) => (
                    <GardenRow
                      key={garden.slug}
                      garden={garden}
                      share={gardenMax === 0 ? 0 : garden.prompts / gardenMax}
                    />
                  ))}
                </div>
              </>
            )}
          </Card>
        </div>

        <div className="mt-4">
          <PhrasePanel phrases={stats.phrases} />
        </div>

        {/* ------------------------------------------------ output and cost */}
        {/*
          These eight panels differ wildly in height — Review delivery is worth
          several settings cards, and every one of them grows or shrinks with
          the account's own data. Two fixed columns therefore left a tall void
          under whichever side happened to end first. A balanced column set
          splits the same sequence wherever the two sides come out even, so the
          void closes no matter what the data does to any single card.
        */}
        <div className="mt-4 gap-4 lg:columns-2">
          <Packed>
            <Card title="Your results" hint="Generated files by type and your most-used agents.">
              {artifactKinds.length === 0 ? (
                <p className="text-xs text-gray-600">Nothing has been produced yet.</p>
              ) : (
                <div className="space-y-2">
                  {artifactKinds.slice(0, 6).map((entry) => (
                    <Bar
                      key={entry.kind}
                      label={entry.label}
                      value={formatCount(entry.count)}
                      share={artifactMax === 0 ? 0 : entry.count / artifactMax}
                    />
                  ))}
                </div>
              )}

              {agents.length > 0 && (
                <>
                  <h3 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-gray-600">
                    Agents
                  </h3>
                  <div className="space-y-2">
                    {agents.slice(0, 6).map((agent) => (
                      <Bar
                        key={agent.kind}
                        label={agent.label}
                        value={formatCount(agent.runs)}
                        share={agentMax === 0 ? 0 : agent.runs / agentMax}
                        meta={agent.failed > 0 ? `${agent.failed} failed` : undefined}
                      />
                    ))}
                  </div>
                </>
              )}
            </Card>
          </Packed>

          <Packed>
            <div className="space-y-4">
              <Card
                title="Response usage"
                hint={
                  totals.measuredReplies === 0
                    ? "No response usage recorded yet."
                    : `Measured across ${formatCount(totals.measuredReplies)} of ${formatCount(totals.replies)} replies.`
                }
              >
                <div className="grid grid-cols-2 gap-3">
                  <Stat value={formatCompact(totals.tokens)} label="Tokens" />
                  <Stat value={formatDuration(totals.thinkingMs)} label="Time generating replies" />
                </div>
              </Card>

              <ModelPanel cost={stats.cost} />
              <PlanUsagePanel />
            </div>
          </Packed>

          <Packed>
            <UsageLedgerPanel />
          </Packed>

          <Packed>
            <ContactsPanel initial={contacts} initialTotal={contactTotal} />
          </Packed>

          <Packed>
            <CalendarSyncPanel
              initial={syncedCalendars}
              vaultConfigured={calendarVaultConfigured}
            />
          </Packed>

          <Packed>
            <ReviewDeliveryPanel />
          </Packed>

          <Packed>
            <StartupPasswordPanel initialEnabled={initialAskPasswordAtStartup} />
          </Packed>

          <Packed>
            <IntermediateResponsesPanel initialEnabled={initialIntermediateResponses} />
          </Packed>

          <Packed>
            <SteerOnSendPanel initialEnabled={initialSteerOnSend} />
          </Packed>

          <Packed>
            <TerminalWindowPanel initialEnabled={initialHeadlessTerminals} />
          </Packed>

          <Packed>
            <DefaultModelPanel />
          </Packed>

          <Packed>
            <FallbackModelPanel />
          </Packed>

          <Packed>
            <ThoughtTopologyPanel initialEnabled={initialThoughtTopologyAutoUpdate} />
          </Packed>

          <Packed>
            <ThemePanel />
          </Packed>

          <Packed>
            <BroskiPanel />
          </Packed>

          <Packed>
            <VoiceAssistantPanel />
          </Packed>

          <Packed>
            <NavbarPanel
              initial={initialShortcuts}
              initialFlowers={initialNavbarFlowers}
              onFlowersChange={setShowNavbarFlowers}
            />
          </Packed>

          <Packed>
            <LocationPanel />
          </Packed>

          <Packed>
            <KeyboardShortcutsPanel />
          </Packed>

          <Packed>
            <BrowserProfilePanel />
          </Packed>

          <Packed>
            <DownloadSettingsPanel />
          </Packed>

          <Packed>
            <WebPdfCleanupPanel initialEnabled={initialWebPdfCleanup} />
          </Packed>

          <Packed>
            <GoogleImageGenerationPanel />
          </Packed>

          <Packed>
            <StartupSoundPanel />
          </Packed>

          <Packed>
            <NotificationSoundPanel />
          </Packed>

          <Packed>
            <ChatRailSoundPanel />
          </Packed>

          <Packed>
            <BrowserNavigationPanel />
          </Packed>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <ClapActionPanel initial={initialClapAction} userId={clapActionUserId} />
          <ClapActionPanel control="snap" initial={initialSnapAction} userId={clapActionUserId} />
        </div>

        {/* ---------------------------------------- reliability and latency */}
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <ReliabilityPanel reliability={stats.reliability} />
          <LatencyPanel latency={stats.latency} />
        </div>

        {/* --------------------------------------------------------- memory */}
        <div className="mt-4">
          <MemoryPanel memory={stats.memory} />
        </div>

        {/* ------------------------------------------------------ audit feed */}
        <AuditFeed entries={stats.audit} />

      </main>
    </div>
  );
}
