/**
 * The plain model call behind "regenerate an earlier answer" has no tools and
 * no pipeline after it. Seen live: shown a transcript, the model imitates
 * Breadboard's own ```breadboard-visual spec blocks, which only a full run
 * turns into a picture, so the new version showed raw JSON. The message's
 * interactive view stays attached to it across versions, so the text itself
 * only needs to be prose.
 */
export const REGENERATE_SYSTEM_PROMPT = [
  "Write a fresh answer to the user's last message, in Markdown.",
  "Answer the same question the earlier reply answered, in your own words.",
  "Do not write ```breadboard-visual blocks, JSON specs or any other tool or visual markup:",
  "nothing will run them. Use prose, lists, tables and $...$ math instead.",
].join(" ");

const FENCE = /^(`{3,}|~{3,})([^\r\n]*)\r?\n[\s\S]*?^\1[^\S\r\n]*(?:\r?\n|$)/gm;

/** Drops fenced Breadboard runtime blocks (```breadboard-visual and kin) a plain answer cannot run. */
export function withoutRuntimeBlocks(markdown: string): string {
  return markdown
    .replace(FENCE, (block: string, _fence: string, info: string) =>
      /^breadboard-/i.test(info.trim()) ? "" : block)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
