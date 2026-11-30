// Where an interactive view sits inside its answer: after the paragraph it
// illustrates rather than after the whole answer. The server checks the
// model's choice against the answer's markdown; the chat finds the same
// paragraph in the rendered text. Both compare words normalised here, so
// markdown, math and punctuation on either side do not break the match.
// Kept free of imports: it runs in the browser too.

const ANCHOR_WORDS = 6;

/** Lower-case words only: no markdown, punctuation, math delimiters or links. */
export function placementWords(text: string): string[] {
  return text
    .replace(/\]\([^)]*\)/g, " ")
    .replace(/[`*_#>$\\[\](){}|~^]/g, " ")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export function placementKey(text: string): string {
  return placementWords(text).slice(0, ANCHOR_WORDS).join(" ");
}

/** Whether rendered paragraph text begins with the anchor's words. */
export function matchesPlacement(paragraphText: string, anchor: string): boolean {
  const key = placementKey(anchor);
  return key.length > 0 && placementKey(paragraphText) === key;
}

function paragraphs(markdown: string): string[] {
  return markdown
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    // Headings, fences, tables and display math are not prose to sit after.
    .filter((block) => block && !/^(#|```|\||\$\$)/.test(block));
}

/**
 * The model's "place after" choice, kept only when it names a prose paragraph
 * of the answer other than its last. Returned as that paragraph's own opening
 * words, so the chat matches what is actually rendered.
 */
export function paragraphAnchor(answer: string, proposed: string | undefined): string | undefined {
  if (!proposed) return undefined;
  const key = placementKey(proposed);
  if (placementWords(proposed).length < 3) return undefined;
  const blocks = paragraphs(answer);
  const index = blocks.findIndex((block) => placementKey(block) === key);
  if (index < 0 || index === blocks.length - 1) return undefined;
  return placementWords(blocks[index]).slice(0, ANCHOR_WORDS).join(" ");
}

/** The `PLACE AFTER: "…"` line the view model writes before its program. */
export function extractPlacement(raw: string): string | undefined {
  const match = raw.match(/^\s*PLACE AFTER:\s*["“']?(.+?)["”']?\s*$/im);
  return match?.[1]?.trim() || undefined;
}

export function withoutPlacementLine(raw: string): string {
  return raw.replace(/^\s*PLACE AFTER:.*$/gim, "").trim();
}

/**
 * The answer's opening prose paragraph as an anchor, for a companion that
 * belongs right under it (a photo strip). Undefined when the answer is one
 * paragraph: after it is where the companion goes anyway.
 */
export function firstParagraphAnchor(answer: string): string | undefined {
  const first = paragraphs(answer)[0];
  return first ? paragraphAnchor(answer, first) : undefined;
}
