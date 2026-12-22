// Pure passage selection. Keep the offline checks independent of the runtime database.
export const EXCERPT_CHARACTERS = 1_400;

// Words that carry no subject in a personal request. Kept local: the chat
// search list keeps "said" and "chat" on purpose, and this one must also drop
// the scaffolding of a question about the past.
const STOP = new Set(`a about above after again against all also am an and any are as at be because been before being
below between both but by can could did do does doing down during each else ever few for from further get got had
has have having he her here hers herself him himself his how i if in into is it its itself just know let like me
mine more most my myself no nor not now of off on once only or other our ours ourselves out over own please same
say said she should so some such tell than that the their theirs them themselves then there these they this those
through to too under until up us very was we were what when where which while who whom why will with would you your
yours yourself yourselves remember recall mentioned mention told talked discussed earlier previously before ago last
time times thing things something stuff one ones much many lot really actually currently`.split(/\s+/));

/** Search words of a request: content words, de-duplicated, in order of appearance. */
export function historySearchTerms(text: string): string[] {
  const words = (text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .match(/[\p{L}\p{N}]+(?:'[\p{L}]+)?/gu) ?? [])
    .map((word) => word.replace(/'s$/, ""))
    .filter((word) => word.length > 1 && !STOP.has(word) && !/^\d{1,2}$/.test(word));
  return [...new Set(words)].slice(0, 24);
}

/**
 * The parts of a long message where the search words cluster: up to two
 * windows, densest first, shown in their original order.
 */
export function excerpt(content: string, terms: string[], size = EXCERPT_CHARACTERS): string {
  const text = content.trim();
  if (text.length <= size) return text;
  const lower = text.toLowerCase();
  const positions: number[] = [];
  for (const term of terms) {
    const stem = term.length > 5 ? term.slice(0, term.length - 2) : term;
    let at = lower.indexOf(stem);
    while (at >= 0 && positions.length < 600) {
      positions.push(at);
      at = lower.indexOf(stem, at + stem.length);
    }
  }
  positions.sort((left, right) => left - right);
  const width = Math.floor(size / 2);
  const densest = (taken: Array<[number, number]>): number | null => {
    let best = 0;
    let bestStart: number | null = null;
    for (let i = 0, j = 0; i < positions.length; i += 1) {
      while (positions[j]! < positions[i]! - width * 0.8) j += 1;
      const start = Math.max(0, Math.min(positions[j]! - Math.floor(width * 0.1), text.length - width));
      if (taken.some(([from, to]) => start < to && start + width > from)) continue;
      if (i - j + 1 > best) {
        best = i - j + 1;
        bestStart = start;
      }
    }
    return bestStart;
  };
  const windows: Array<[number, number]> = [];
  for (let n = 0; n < 2; n += 1) {
    const start = densest(windows);
    if (start === null) break;
    windows.push([start, start + width]);
  }
  if (!windows.length) windows.push([0, width]);
  // Unused room goes to the message's end, where asides usually sit.
  if (windows.length === 1) windows.push([text.length - width, text.length]);
  windows.sort((left, right) => left[0] - right[0]);
  const merged: Array<[number, number]> = [];
  for (const window of windows) {
    const last = merged.at(-1);
    if (last && window[0] <= last[1]) last[1] = Math.max(last[1], window[1]);
    else merged.push([...window]);
  }
  return merged.map(([from, to], index) =>
    `${from > 0 && index === 0 ? "…" : ""}${text.slice(from, to).trim()}${to < text.length ? "…" : ""}`).join(" ");
}
