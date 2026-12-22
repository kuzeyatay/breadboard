/** Refresh Garden documents after an authoring or reviewed proposal change. */
export const GARDEN_DOCUMENTS_CHANGED_EVENT = "breadboard:garden-documents-changed";

/** A saved edit invalidates the reader. Always reload the canonical Markdown,
 * never render a replacement passage or a tool argument as the whole note. */
export function handleGardenPageEditResult(toolName: unknown, details: unknown) {
  if (toolName !== "garden_propose_page_revision" || typeof window === "undefined") return;
  if (!details || typeof details !== "object") return;
  const { result, data } = details as Record<string, unknown>;
  let value = result ?? data;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return; }
  }
  if (!value || typeof value !== "object") return;
  const { status, saved, gardenId, slug, folder } = value as Record<string, unknown>;
  if (status !== "applied" || saved !== true || typeof gardenId !== "string" || !gardenId ||
      typeof slug !== "string" || !slug) return;
  window.dispatchEvent(new CustomEvent(GARDEN_DOCUMENTS_CHANGED_EVENT, {
    detail: { gardenId, slug, folder: typeof folder === "string" ? folder : "" },
  }));
  window.dispatchEvent(new CustomEvent("sb:markdown-updated", { detail: { cluster: gardenId, slug } }));
}
