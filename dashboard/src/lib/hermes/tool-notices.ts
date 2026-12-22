// Things a tool says the person must hear, and the backstop that makes sure the
// answer says them.
//
// A tool can finish "successfully" and still not have done what it was asked:
// a checker without its model, a search that fell back to a weaker source, a
// file written but not verified. On 2026-12-03 a /humanize pass ran four
// checks with no AI-text detector (its install had been refused for disk
// space) and the agent delivered the result as a finished pass. Nothing was
// wrong with the agent's tools; the limitation simply never reached the
// person.
//
// The convention, for every Breadboard tool:
//   - `tell_the_user`: a plain sentence (or list of them) the person needs to
//     hear about this result: what did not work, and what it means.
//   - `degraded`: the same, for a result that is usable but reduced.
//   - `unavailable`: `{ detail }` (or a sentence) for a part that could not run.
//   - `installation_notice`: a known completion message, shown as a success.
// The plugin hoists these to the top of the result the model reads, the
// runtime prompt tells the model to say them, and `withToolNotices` appends
// any the final answer left out, so the person is never left in the dark.

export const BOOK_CATALOG_READY = "Breadboard downloaded the book catalog. Offline search is ready.";

const MAX_NOTICES = 3;
const MAX_NOTICE_CHARS = 300;
const MAX_DEPTH = 4;

function sentence(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > MAX_NOTICE_CHARS ? `${text.slice(0, MAX_NOTICE_CHARS - 1).trimEnd()}…` : text;
}

function detailOf(value: unknown): string | null {
  if (typeof value === "string") return sentence(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return sentence(record.detail) ?? sentence(record.message);
  }
  return null;
}

function parse(result: unknown): unknown {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    // Not JSON (or cut short): the explicit field is still worth finding.
    const found = [...result.matchAll(/"tell_the_user"\s*:\s*"((?:[^"\\]|\\.)*)"/g)];
    return found.length ? { tell_the_user: found.map((match) => match[1].replace(/\\"/g, '"')) } : null;
  }
}

/** Every notice a tool result carries, in the order found, deduplicated. */
export function toolResultNotices(result: unknown): string[] {
  const notices: string[] = [];
  const add = (text: string | null) => {
    if (text && !notices.includes(text)) notices.push(text);
  };
  const walk = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 50)) walk(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.installation_notice === BOOK_CATALOG_READY) add(BOOK_CATALOG_READY);
    const told = record.tell_the_user;
    if (Array.isArray(told)) told.forEach((item) => add(sentence(item)));
    else add(sentence(told));
    if (record.degraded !== undefined && record.degraded !== false && record.degraded !== null) {
      add(detailOf(record.degraded));
    }
    if (record.unavailable !== undefined && record.unavailable !== null) {
      add(detailOf(record.unavailable));
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === "tell_the_user" || key === "degraded" || key === "unavailable") continue;
      walk(child, depth + 1);
    }
  };
  walk(parse(result), 0);
  // A raw reason is usually repeated inside the sentence that explains it
  // ("did not run (not enough disk space)"): keep only the fuller one.
  const folded = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return notices.filter(
    (notice, index) =>
      !notices.some((other, at) => at !== index && other.length > notice.length && folded(other).includes(folded(notice))),
  );
}

const FAILURE_LANGUAGE =
  /\b(could ?n[o']t|could not|did ?n[o']t|did not|was ?n[o']t|was not|were ?n[o']t|is ?n[o']t|not available|unavailable|unable|failed|fails|error|missing|refused|skipped|without|no longer|not (?:run|ran|installed|checked|verified|scored|loaded)|did not run)\b/i;
const STOPWORDS = new Set([
  "about", "after", "again", "because", "before", "being", "could", "every", "first", "might",
  "never", "other", "should", "since", "still", "their", "there", "these", "thing", "those",
  "under", "until", "where", "which", "while", "would", "check", "checked", "result", "results",
  "this", "that", "with", "from", "have", "were", "they", "been", "only", "also", "into", "some",
  "will", "when", "what", "then", "than", "them", "more", "most", "such", "each", "does", "done",
  "your", "here", "just", "like", "over", "very", "much", "make", "made", "work", "didn",
  "couldn", "wasn", "isn", "pass", "used",
]);

function keywords(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? []).filter((word) => !STOPWORDS.has(word)),
  );
}

/**
 * Whether the answer already tells the person about this notice: some
 * sentence uses failure language and shares a meaningful word with it.
 */
export function answerMentionsNotice(answer: string, notice: string): boolean {
  if (notice === BOOK_CATALOG_READY) {
    return /\b(downloaded|installed|ready)\b/i.test(answer) && /\b(catalog|archive|offline search)\b/i.test(answer);
  }
  const wanted = keywords(notice);
  if (!wanted.size) return FAILURE_LANGUAGE.test(answer);
  return answer
    .split(/(?<=[.!?])\s+|\n+/)
    .some((part) => FAILURE_LANGUAGE.test(part) && [...keywords(part)].some((word) => wanted.has(word)));
}

/**
 * The answer, with any notice it left out added as a short closing line.
 * An answer that already says it is returned unchanged.
 */
export function withToolNotices(answer: string, notices: readonly string[]): string {
  if (!answer.trim()) return answer;
  if (notices.includes(BOOK_CATALOG_READY) && !answerMentionsNotice(answer, BOOK_CATALOG_READY)) {
    answer = answer.trimEnd() + "\n\n" + BOOK_CATALOG_READY;
  }
  const missing = notices.filter((notice) => notice !== BOOK_CATALOG_READY && !answerMentionsNotice(answer, notice)).slice(0, MAX_NOTICES);
  if (!missing.length) return answer;
  const end = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);
  const line =
    missing.length === 1
      ? `One thing didn't work as expected: ${end(missing[0])}`
      : `Some things didn't work as expected: ${missing.map(end).join(" ")}`;
  return `${answer.trimEnd()}\n\n${line}`;
}
