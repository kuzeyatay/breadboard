/** Keep the assistant's prose preference out of code, math and link targets. */
const EM_DASH = "—";

/** Openers after which a dash is dropped rather than turned into a comma. */
const OPENERS = new Set(["(", "[", "{", '"', "'", "“", "‘"]);

function replacementFor(left: string, next: string): string {
  const strong = left.endsWith("**") || left.endsWith("__");
  const previous = left.at(strong ? -3 : -1);
  // Line-leading and line-trailing dashes carry no clause to join.
  if (!previous || previous === "\n" || previous === "\r") return "";
  if (!next || next === "\n" || next === "\r") return "";
  if (OPENERS.has(previous)) return "";
  // "…, — like this" would otherwise double the punctuation.
  if (/[,;:.!?]/.test(previous)) return " ";
  // A bold list label followed by a new sentence should not read
  // "**Limits**, Use them ...". Preserve a number range inside emphasis.
  if (strong && /\p{Lu}/u.test(next)) return ". ";
  // A numeric range keeps its meaning; a comma would destroy it.
  if (/\d/.test(previous) && /\d/.test(next)) return " to ";
  return ", ";
}

export interface EmDashFilter {
  /** Rewrite what can be decided now; hold back what needs the next chunk. */
  push(chunk: string): string;
  /** Emit whatever is still held back at the end of the stream. */
  flush(): string;
}

/**
 * Markup may split anywhere between chunks. Emit delimiters immediately and
 * count their run until the next character tells us which span opens/closes.
 * Only spaces and dashes in prose ever need to wait for right-hand context.
 */
export function createEmDashFilter(): EmDashFilter {
  let marker = "";
  let literal = "";
  let linkDepth = 0;
  let inUrl = false;
  let tail = "";
  let pending = "";
  let left = "";

  function inLiteral(text: string, index: number): boolean {
    const char = text[index];
    const previous = text[index - 1];
    if (linkDepth) {
      if (char === "(" && previous !== "\\") linkDepth++;
      if (char === ")" && previous !== "\\") linkDepth--;
      if (char === "\n") linkDepth = 0;
      return true;
    }
    if (inUrl) {
      if (!/[\s<>]/.test(char)) return true;
      inUrl = false;
    }

    if (marker && char !== marker[0]) {
      if (literal) {
        const fence = literal.length >= 3 && marker[0] === literal[0];
        if (marker === literal || (fence && marker.length >= literal.length)) literal = "";
      } else if (marker[0] === "`" || (marker[0] === "~" && marker.length >= 3)) {
        literal = marker;
      } else if (marker === "$$" || (marker === "$" && !/[\s\d]/.test(char))) {
        // A price like $10 should not hide punctuation in the rest of the line.
        literal = marker;
      }
      marker = "";
    }
    if (char === "\n" && (literal === "`" || literal === "``" || literal === "$")) literal = "";
    if (literal === ")" || literal === "]") {
      if (char === literal && previous === "\\") literal = "";
      return true;
    }
    if (char === "`" || char === "~" || char === "$") {
      if (previous !== "\\" || literal.startsWith("`") || literal.startsWith("~")) marker += char;
      return true;
    }
    if (literal) return true;
    if (previous === "\\" && (char === "(" || char === "[")) {
      literal = char === "(" ? ")" : "]";
    } else if (previous === "]" && char === "(") {
      linkDepth = 1;
    } else if (char === "/" && previous === "/") {
      inUrl = /https?:\/\/$/i.test(text.slice(Math.max(0, index - 7), index + 1));
    }
    return false;
  }

  function settle(next: string): string {
    // A standalone table cell can denote a missing value. Replacing it
    // with a comma corrupts the data, including at an unpiped row edge.
    const cell = (left.endsWith("|") && (!next || /[|\r\n]/.test(next))) ||
      (next === "|" && (!left || /[\r\n]$/.test(left)));
    const result = !cell && pending.includes(EM_DASH) ? replacementFor(left, next) : pending;
    pending = "";
    return result;
  }

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      const text = tail + chunk;
      let output = "";
      for (let i = tail.length; i < text.length; i++) {
        const char = text[i];
        if (!inLiteral(text, i) && (char === EM_DASH || char === " " || char === "\t")) {
          if (!pending) left = text.slice(Math.max(0, i - 3), i);
          pending += char;
          continue;
        }
        if (pending) output += settle(char);
        output += char;
      }
      tail = text.slice(-7); // "https:/" before a split URL
      return output;
    },
    flush: () => settle(""),
  };
}

/** Completion and streaming share the same punctuation decisions. */
export function stripEmDashes(text: string): string {
  if (!text || !text.includes(EM_DASH)) return text;
  const filter = createEmDashFilter();
  return filter.push(text) + filter.flush();
}
