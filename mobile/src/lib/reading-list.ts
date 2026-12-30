import type { Connection, Garden, Item, Saved } from "../types";
import { readPrivate, writePrivate, uuid, saveConnection, loadConnection } from "./platform";
import { SerializedAsyncQueue } from "./serialized-async-queue";

type RecordItem = { garden: Garden; item: Item; saved: number; key: string };
const queue = new SerializedAsyncQueue();
export const changeConnection = (value: Connection | null) => queue.run(() => saveConnection(value));
async function ensureOwner(id: string) {
  if ((await loadConnection())?.device.id !== id) throw new Error("Device disconnected.");
}
const encode = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
async function read<T>(key: string): Promise<T | null> {
  const bytes = await readPrivate(key);
  return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null;
}
export const sameItem = (item: Item, garden: Garden) =>
  (r: RecordItem) => r.item.id === item.id && r.garden.slug === garden.slug;
export async function savedItems() { return await read<RecordItem[]>("index") ?? []; }
export const saveOffline = (id: string, record: Saved, bytes?: Uint8Array) => queue.run(async () => {
  await ensureOwner(id);
  const list = await savedItems();
  const key = uuid();
  const { garden, item, saved } = record;
  const matches = sameItem(item, garden);
  const next = [{ garden, item, key, saved }, ...list.filter(r => !matches(r))];
  if (bytes) await writePrivate(key + ".bytes", bytes);
  await writePrivate(key, encode(record));
  await writePrivate("index", encode(next));
  const old = list.find(matches);
  if (old) await removeRecord(old);
  return next;
});
async function removeRecord(record: RecordItem) {
  await writePrivate(record.key, null);
  await writePrivate(record.key + ".bytes", null);
}
export const removeOffline = (id: string, garden: Garden, item: Item) => queue.run(async () => {
  await ensureOwner(id);
  const list = await savedItems();
  const matches = sameItem(item, garden);
  const old = list.find(matches);
  const next = list.filter(r => !matches(r));
  await writePrivate("index", encode(next));
  if (old) await removeRecord(old);
  return next;
});
export async function loadOffline(garden: Garden, item: Item) {
  const match = (await savedItems()).find(sameItem(item, garden));
  if (!match) throw new Error("The file is no longer saved on this device.");
  const record = await read<Saved>(match.key);
  if (!record) throw new Error("Save this file again while connected.");
  return { record, bytes: await readPrivate(match.key + ".bytes") };
}

export const saveOfflinePage = (id: string, garden: Garden, item: Item, page: number) => queue.run(async () => {
  await ensureOwner(id);
  const match = (await savedItems()).find(sameItem(item, garden));
  if (!match) return;
  const record = await read<Saved>(match.key);
  if (record && record.page !== page) await writePrivate(match.key, encode({ ...record, page }));
});

type Draft = { chat: string; text: string; at: number };
// Use the same encrypted store and serialized owner checks as offline files.
// Never store attachment data, provider options or pending requests here.
export const loadDraft = (owner: string, chat: string) => queue.run(async () => {
  await ensureOwner(owner);
  const entries = await read<Draft[]>("drafts");
  return entries?.find(entry => entry.chat === chat && Date.now() - entry.at < 7 * 86400000)?.text ?? "";
});
export const saveDraft = (owner: string, chat: string, text: string) => queue.run(async () => {
  await ensureOwner(owner);
  const entries = (await read<Draft[]>("drafts") ?? []).filter(entry =>
    entry.chat !== chat && Date.now() - entry.at < 7 * 86400000);
  if (text.trim()) entries.unshift({ chat, text:text.slice(0,64000), at:Date.now() });
  await writePrivate("drafts", entries.length ? encode(entries.slice(0,10)) : null);
});
