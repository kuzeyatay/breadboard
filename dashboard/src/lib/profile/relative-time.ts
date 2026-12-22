import { formatShortDate } from "../calendar/format.ts";
import { parseChatTimestamp } from "../chat-time-separators.ts";

/** "3 hours ago" while that is still the useful framing, a date afterwards. */
export function relativeTime(value: string, renderedAtMs: number): string {
  const at = parseChatTimestamp(value);
  if (at === null) return formatShortDate(value.slice(0, 10));
  const minutes = Math.floor(Math.max(0, renderedAtMs - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatShortDate(value.slice(0, 10));
}
