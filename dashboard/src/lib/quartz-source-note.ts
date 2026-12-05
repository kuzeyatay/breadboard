/** Both the pre-paint Quartz script and its host must agree on which pages need an original. */
export function quartzSourceNote(path: string) {
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { return null; }
  const parts = decoded.replace(/^\/+|\/+$/g, "").replace(/\.html$/i, "").split("/");
  if (parts[0] === "garden" && parts[1]?.toLowerCase() !== "sources") parts.shift();
  const cluster = parts.shift();
  if (!cluster || parts[0]?.toLowerCase() !== "sources" || parts.length < 2 ||
      parts.some(part => !part) || /^_?index$/i.test(parts.at(-1)!)) return null;
  return { cluster, slug: parts.join("/") };
}
