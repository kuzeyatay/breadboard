// Admission estimate, not V8 heap accounting. Count string storage plus a
// conservative allowance for each JSON property and object. Messages are
// immutable React values, so a streamed update only walks the new objects.
const estimates = new WeakMap<object, number>();
export function cacheWeight(value: unknown, depth = 0): number {
  if (typeof value === "string") return 24 + value.length * 2;
  if (!value || typeof value !== "object") return 16;
  if (depth > 48) return Infinity;
  const cached = estimates.get(value);
  if (cached !== undefined) return cached;
  let bytes = 48;
  if (Array.isArray(value)) {
    for (const entry of value) bytes += 8 + cacheWeight(entry, depth + 1);
  } else {
    for (const key of Object.keys(value)) {
      bytes += 16 + key.length * 2 + cacheWeight((value as Record<string, unknown>)[key], depth + 1);
    }
  }
  estimates.set(value, bytes);
  return bytes;
}
