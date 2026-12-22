export type Thumbnail =
  | { kind: "image"; src: string }
  | { kind: "sheet"; rows: string[][]; bold: boolean[][]; numeric: boolean[][] }
  | { kind: "lines"; lines: { text: string; heading: boolean }[]; mono: boolean }
  | { kind: "none" };

function estimateBytes(key: string, value: Thumbnail): number {
  // Estimate retained JS data, excluding any independently owned canvas/GPU pixels.
  let bytes = 256 + key.length * 2;
  if (value.kind === "image") bytes += value.src.length; // ASCII data URL
  if (value.kind === "lines") for (const line of value.lines) bytes += 64 + line.text.length * 2;
  if (value.kind === "sheet") for (const row of value.rows) {
    bytes += 128;
    for (const cell of row) bytes += 48 + cell.length * 2;
  }
  return bytes;
}

interface Entry {
  promise: Promise<Thumbnail>;
  users: number;
  bytes: number;
}

/** Only completed, unmounted cards count against the per-renderer reuse budget. */
export function createThumbnailCache(maxBytes = 8 * 1024 * 1024, maxCount = 128) {
  const entries = new Map<string, Entry>();
  const idle = new Set<string>();
  let bytes = 0;

  function releaseIfIdle(key: string, entry: Entry) {
    if (entry.users || !entry.bytes || entries.get(key) !== entry) return;
    idle.add(key);
    bytes += entry.bytes;
    while (idle.size > maxCount || bytes > maxBytes) {
      const oldest = idle.values().next().value!;
      bytes -= entries.get(oldest)!.bytes;
      idle.delete(oldest);
      entries.delete(oldest);
    }
  }

  return function acquire(key: string, build: () => Promise<Thumbnail>) {
    let entry = entries.get(key);
    if (!entry) {
      const promise = build().then(value => {
        current.bytes = estimateBytes(key, value);
        releaseIfIdle(key, current);
        return value;
      }, (): Thumbnail => {
        // An upload may still be landing. A later mount should retry.
        if (entries.get(key) === current) entries.delete(key);
        return { kind: "none" };
      });
      const current: Entry = { promise, users: 0, bytes: 0 };
      entries.set(key, current);
      entry = current;
    }
    if (idle.delete(key)) bytes -= entry.bytes;
    entry.users++;
    let released = false;
    return {
      promise: entry.promise,
      release() {
        if (released) return;
        released = true;
        entry.users--;
        releaseIfIdle(key, entry);
      },
    };
  };
}
