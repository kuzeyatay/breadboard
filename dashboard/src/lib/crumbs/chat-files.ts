/** Where a shared file's ciphertext is in Google Drive, and the key that opens it. Only ever sent inside an encrypted message. */
export interface ChatFile { drive: string; key: string; name: string; size: number }

/** File references another member sent, checked like anything typed here. */
export function filesOf(value: unknown): { files?: ChatFile[] } {
  if (!Array.isArray(value)) return {};
  const files = value.slice(0, 10).flatMap((raw): ChatFile[] => {
    const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    return typeof item.drive === "string" && /^[a-zA-Z0-9_-]{10,200}$/.test(item.drive) && typeof item.key === "string" && /^[A-Za-z0-9_-]{43}$/.test(item.key)
      && typeof item.name === "string" && item.name.trim() && typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0
      ? [{ drive: item.drive, key: item.key, name: item.name.slice(0, 240), size: Math.floor(item.size) }] : [];
  });
  return files.length ? { files } : {};
}
