// Fenced blocks in a chat answer that are payloads for Breadboard's own runtime.
// Free of imports: the chat renderer and its tests both use it.

/**
 * A fenced `breadboard-…` block whose body is a JSON object: a payload for
 * Breadboard's own runtime, never something to read. A block in that language
 * holding anything else (someone asking what such a block looks like, shown as
 * prose or a snippet) is still displayed.
 */
export function isRuntimeHandleBlock(language: string | undefined, code: string): boolean {
  if (!language?.startsWith('breadboard-')) return false;
  try {
    const parsed: unknown = JSON.parse(code);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}
