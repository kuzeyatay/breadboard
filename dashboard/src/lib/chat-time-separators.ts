export const CHAT_TIME_SEPARATOR_INTERVAL_MS = 60 * 60 * 1_000;

export interface TimestampedChatMessage {
  createdAt?: string;
}

/**
 * Parse timestamps carried by chat records.
 *
 * SQLite's `datetime('now')` is UTC but is stored as `YYYY-MM-DD HH:mm:ss`,
 * without a timezone suffix. Browsers interpret that shape as local time,
 * which adds the local UTC offset to live response timers. Normalize only the
 * exact SQLite shape; ISO timestamps that already carry an offset pass through.
 */
export function parseChatTimestamp(value: string | undefined): number | null {
  if (!value) return null;
  const normalized =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
      ? `${value.replace(" ", "T")}Z`
      : value;
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * Recover the wall-clock instant at which a streamed response settled.
 *
 * Assistant rows are created when a turn begins, while `responseDurationMs`
 * is frozen only after the response stream closes. Keeping those two durable
 * values separate lets restored transcripts show the actual finish time
 * without replacing the message's chronological start time.
 */
export function chatResponseCompletedAt(
  startedAt: string | undefined,
  responseDurationMs: number | undefined,
): string | undefined {
  const startedAtMs = parseChatTimestamp(startedAt);
  if (
    startedAtMs === null ||
    typeof responseDurationMs !== "number" ||
    !Number.isFinite(responseDurationMs) ||
    responseDurationMs < 0
  ) {
    return undefined;
  }
  return new Date(startedAtMs + Math.trunc(responseDurationMs)).toISOString();
}

/** Format the compact clock shown beside a completed response's actions. */
export function formatChatClockTime(
  value: string | undefined,
  locale?: string,
): string | null {
  const timestamp = parseChatTimestamp(value);
  if (timestamp === null) return null;
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

function sameLocalDay(left: number, right: number): boolean {
  const leftDate = new Date(left);
  const rightDate = new Date(right);
  return (
    leftDate.getFullYear() === rightDate.getFullYear() &&
    leftDate.getMonth() === rightDate.getMonth() &&
    leftDate.getDate() === rightDate.getDate()
  );
}

function localDayStart(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

// The per-transcript formatter lives for one pass. Share the expensive Intl
// objects across rows, without retaining an old locale or zone between calls.
function separatorFormatter(now: number, locale?: string) {
  const current = new Date(now);
  const currentStart = localDayStart(current);
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  let weekday: Intl.DateTimeFormat | undefined;
  let monthDay: Intl.DateTimeFormat | undefined;
  let withYear: Intl.DateTimeFormat | undefined;
  return (timestamp: number): string => {
    const date = new Date(timestamp);
    const time = clock.format(date);
    const dayDifference = Math.round((currentStart - localDayStart(date)) / (24 * 60 * 60 * 1_000));
    if (dayDifference === 0) return `Today ${time}`;
    if (dayDifference === 1) return `Yesterday ${time}`;
    if (dayDifference > 1 && dayDifference < 7) {
      weekday ??= new Intl.DateTimeFormat(locale, { weekday: "long" });
      return `${weekday.format(date)} ${time}`;
    }
    const calendar = date.getFullYear() === current.getFullYear()
      ? (monthDay ??= new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }))
      : (withYear ??= new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric" }));
    return `${calendar.format(date)} ${time}`;
  };
}

export function formatChatTimeSeparator(
  timestamp: number,
  now = Date.now(),
  locale?: string,
): string {
  return separatorFormatter(now, locale)(timestamp);
}

/**
 * Place a timestamp before the first timestamped message, at every local date
 * boundary, and at least once per hour of transcript time. The interval is
 * measured from the last separator rather than the immediately previous
 * message so a busy conversation still receives hourly markers.
 */
export function chatTimeSeparatorLabels(
  messages: readonly TimestampedChatMessage[],
  now = Date.now(),
  locale?: string,
): Array<string | null> {
  let lastSeparatorAt: number | null = null;
  let format: ReturnType<typeof separatorFormatter> | undefined;

  return messages.map((message) => {
    const timestamp = parseChatTimestamp(message.createdAt);
    if (timestamp === null) return null;

    const shouldShow =
      lastSeparatorAt === null ||
      (timestamp > lastSeparatorAt &&
        (!sameLocalDay(timestamp, lastSeparatorAt) ||
          timestamp - lastSeparatorAt >= CHAT_TIME_SEPARATOR_INTERVAL_MS));
    if (!shouldShow) return null;

    lastSeparatorAt = timestamp;
    format ??= separatorFormatter(now, locale);
    return format(timestamp);
  });
}
