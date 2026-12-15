import type { TabRecord } from "../tab-lifecycle.ts";

// Bundled web fixtures may not supply Node's process global.
export const chatWindowEnabled = (() => {
  try { return process.env.NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW === "1"; }
  catch { return false; }
})();

// This read-only payload deliberately has no ChatSession.messages field.
// Partial transcripts can never be used by the full-history save path.
export const WINDOW_ROWS = 12;
export const MIN_WINDOW_CHAT_ROWS = 48;
export const WINDOW_ROW_CHARS = 8_192;

export type GardenWindowRow = { id: string; role: "user" | "assistant"; content: string };
export type GardenWindow = {
  viewer: number;
  garden: number;
  thread: number;
  conversationId: string;
  revision: string;
  first: number;
  total: number;
  rows: GardenWindowRow[];
};

export type WindowAnchor = { position: number | "end"; id: string };
export function windowAnchor(value?: string): WindowAnchor | null {
  const match = /^(end|0|[1-9]\d{0,7})\.(msg_[1-9]\d{0,15})$/.exec(value ?? "");
  if (!match || !Number.isSafeInteger(Number(match[2].slice(4)))) return null;
  return { position: match[1] === "end" ? "end" : Number(match[1]), id: match[2] };
}

export function chatStamp(viewer: number, garden: number, updated: string, latest: string | null | undefined, total: number) {
  const stamp = [updated, latest ?? "", total].join(":").replaceAll(" ", "T");
  return `chat:${viewer}:${garden}:${stamp}`;
}

export function windowBounds(anchor: WindowAnchor, total: number) {
  const index = anchor.position === "end" ? total - 1 : anchor.position;
  if (!Number.isSafeInteger(total) || total < MIN_WINDOW_CHAT_ROWS || index >= total) return null;
  return { index, first: Math.max(0, Math.min(total - WINDOW_ROWS, index - 1)) };
}

// Re-check the independent, live rail before every paint, including after
// navigation or a permission change while a response was in flight.
export function currentGardenWindow(
  value: GardenWindow | null,
  record: TabRecord,
  viewer: number,
  garden: number,
  chat: { id: number; isOwn?: boolean; updated_at: string; latestAssistantVersion?: string | null;
    active?: boolean; archived?: boolean; temporary?: boolean; conversationId?: string | null } | null,
) {
  if (!value || !chat?.isOwn || chat.active || chat.temporary || chat.archived ||
      value.thread !== chat.id || String(chat.id) !== record.thread || value.viewer !== viewer ||
      value.garden !== garden || !chat.conversationId || value.conversationId !== chat.conversationId ||
      value.revision !== record.revision || value.revision !== chatStamp(viewer, garden, chat.updated_at,
        chat.latestAssistantVersion, value.total)) return null;
  const anchor = windowAnchor(record.anchor);
  const bounds = anchor && windowBounds(anchor, value.total);
  if (!bounds || value.first !== bounds.first || !Array.isArray(value.rows) || value.rows.length !== WINDOW_ROWS ||
      !value.rows.every(row => row && (row.role === "user" || row.role === "assistant") &&
        typeof row.id === "string" && /^msg_[1-9]\d*$/.test(row.id) &&
        typeof row.content === "string" && row.content.length > 0 && row.content.length <= WINDOW_ROW_CHARS) ||
      value.rows[bounds.index - bounds.first].id !== anchor.id) return null;
  return value;
}
