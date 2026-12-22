import { isDeepStrictEqual } from "node:util";

type Items = Record<string, unknown>;
type Changes = Record<string, { oldValue?: unknown; newValue?: unknown }>;

function keys(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  if (!values.every(key => typeof key === "string")) throw new Error("Invalid storage keys.");
  return values;
}

function size(key: string, value: unknown): number {
  return Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value));
}

/** Local, per-extension fallback for Electron builds that expose storage.sync
 * but reject calls. Never mix these keys with the native storage.local area. */
export class ExtensionSyncStorage {
  private items: Map<string, unknown>;

  constructor(saved: unknown) {
    this.items = new Map(saved && typeof saved === "object" ? Object.entries(saved) : []);
  }

  snapshot() { return Object.fromEntries(this.items); }

  invoke(method: string, input: unknown, changed: (changes: Changes) => void) {
    if (method === "getKeys") return [...this.items.keys()];
    if (method === "get") {
      if (input == null) return this.snapshot();
      const defaults = typeof input === "object" && !Array.isArray(input) ? input as Items : undefined;
      const wanted = defaults ? Object.keys(defaults) : keys(input);
      return Object.fromEntries(wanted.filter(key => defaults || this.items.has(key))
        .map(key => [key, this.items.has(key) ? this.items.get(key) : defaults?.[key]]));
    }
    if (method === "getBytesInUse") {
      const wanted = input == null ? this.items.keys() : new Set(keys(input));
      let total = 0;
      for (const key of wanted) if (this.items.has(key)) total += size(key, this.items.get(key));
      return total;
    }
    const next = new Map(this.items);
    if (method === "clear") next.clear();
    else if (method === "remove") {
      for (const key of keys(input)) next.delete(key);
    } else if (method === "set" && input && typeof input === "object" && !Array.isArray(input)) {
      // Match chrome.storage's JSON values. Validate the entire transaction
      // before publishing any key or change event.
      const values = JSON.parse(JSON.stringify(input));
      for (const [key, value] of Object.entries(values)) {
        if (size(key, value) > 8192) throw new Error("QUOTA_BYTES_PER_ITEM exceeded.");
        next.set(key, value);
      }
      if (next.size > 512) throw new Error("MAX_ITEMS exceeded.");
      let total = 0;
      for (const [key, value] of next) total += size(key, value);
      if (total > 102400) throw new Error("QUOTA_BYTES exceeded.");
    } else throw new Error("Invalid sync storage operation.");

    const changes: Changes = Object.create(null);
    for (const [key, oldValue] of this.items) {
      if (!next.has(key)) changes[key] = { oldValue };
      else if (!isDeepStrictEqual(oldValue, next.get(key))) changes[key] = { oldValue, newValue: next.get(key) };
    }
    for (const [key, newValue] of next) if (!this.items.has(key)) changes[key] = { newValue };
    if (!Object.keys(changes).length) return;
    this.items = next;
    changed(changes);
  }
}
