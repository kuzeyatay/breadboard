import type { Bot, Chat, Garden } from "../types";
import { matches } from "./library.ts";

export type HistoryEntry = { key: string; chat: Chat; context?: Garden; bot?:Bot } | { key: string; heading: string };

// A garden is a view onto the full history. It must never change which
// conversations the phone can open or claim the entire account is empty.
export function historyRows(chats: Chat[], gardens: Garden[], query: string, garden?: Garden, scoped = false, team?:Bot[], collapsed = false) {
  const bySlug = new Map(gardens.map(g => [g.slug, g]));
  const local = garden ? chats.filter(chat => chat.garden === garden.slug) : [];
  const inGarden = !!garden && scoped && local.length > 0;
  const dedicated = new Map(team?.filter(bot=>bot.chatId).map(bot=>[bot.chatId,bot]));
  const botRows: HistoryEntry[] = [];
  const pinned: HistoryEntry[] = [];
  const recent: HistoryEntry[] = [];
  const list = inGarden ? local : chats;
  const needle = query.trim();
  let total = 0;
  for (const chat of list) {
    const bot = dedicated.get(chat.id);
    // As on desktop, opening a preset does not count as contacting it.
    // A custom or removed bot's saved chat stays with ordinary history.
    if (bot?.contacted === false && !inGarden) continue;
    total++;
    const context = chat.garden ? bySlug.get(chat.garden) : undefined;
    if (needle && !matches(needle, [chat.title, bot?.name, bot?.handle && "@"+bot.handle, chat.garden, context?.name, context ? "Workspace" : "Terminal"].join(" "))) continue;
    const row = { chat, context, bot, key: "chat-" + chat.id };
    (bot?.contacted && !inGarden ? botRows : chat.pinned ? pinned : recent).push(row);
  }
  const rows: HistoryEntry[] = [];
  if (team && !inGarden && (!needle || botRows.length)) {
    rows.push({key:"bots",heading:"Bots"});
    if (!collapsed || needle) rows.push(...botRows);
  }
  if (pinned.length) rows.push({key:"pins", heading:"Pinned"}, ...pinned);
  if (recent.length) rows.push({key:"recent", heading:needle ? "Results" : "Recents"}, ...recent);
  return { rows, total, bots:botRows.length, found: pinned.length + recent.length + botRows.length, inGarden, here:local.length };
}
