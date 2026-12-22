// An activity segment joins accessibility lines from successive frames.
// Preserve the evidence in its original order, including nearby qualifications.
// Unlike a chat, a window's last line is often an unrelated panel.
const field = /^[\p{L}\d][\p{L}\d _-]{0,32}[:：]\s/u;
const outcome = /^(?:(?:latest|current|final|updated|new)\s+)?(?:status|state|result|outcome|error|warning|confirmation|receipt|reference|failure|reason|note|exception|correction|update)\b/i;
const words = (value: string) => value.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "")
  .match(/[\p{L}\p{N}]+/gu) ?? [];
function root(word: string) {
  return word.length > 4 ? word.replace(/^(.{3,}?)(?:ed|ing|s)$/u, "$1") : word;
}

function prefix(text: string, limit: number) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

/** Extract the strongest nearby lines, without filling spare space with unrelated text.
 * A title-only FTS hit can still supply context at the top of the selected window. */
export function screenPassage(content: string, terms: string[], limit: number) {
  const text = content.trim();
  if (!text || limit <= 0) return "";
  const wanted = new Set(terms.flatMap(words).map(root));
  const spans = text.split(/(\r?\n+|(?<=[.!?])\s+(?=[\p{L}\d][\p{L}\d _-]{0,32}[:：]\s))/u);
  const parts = spans.filter((_, i) => i % 2 === 0);
  const hits = parts.map(part => new Set(words(part).map(root).filter(word => wanted.has(word))));
  const picks = hits.map((set, i) => ({ i, score: set.size })).filter(({score}) => score)
    .sort((a,b) => b.score - a.score);
  if (!picks.length || limit <= 2) return prefix(text, limit);
  // Older activity rows can contain an entire window on one line. Keep
  // the match in view, even when it falls beyond the character budget.
  const strongest = parts[picks[0].i];
  if (strongest.length > limit - 2) {
    const hit = strongest.matchAll(/[\p{L}\p{M}\p{N}]+/gu)
      .find(match => words(match[0]).some(word => wanted.has(root(word))));
    let start = Math.max(0, Math.min(strongest.length - limit + 1, (hit?.index ?? 0) - Math.floor(limit / 4)));
    if (/[\uDC00-\uDFFF]/.test(strongest.charAt(start))) start++;
    return prefix(start ? "…" + strongest.slice(start) : strongest, limit);
  }
  const selected = new Set<number>();
  let space = limit - 2;
  const include = (i: number) => {
    if (selected.has(i)) return;
    if (selected.size && (selected.size >= 6 || parts[i].length + 3 > space)) return;
    selected.add(i);
    space -= parts[i].length + 3;
  };
  // The stored lines are short. Neighbouring lines can complete a sentence
  // or contain a status update. An independent labelled field needs its own match.
  for (const {i} of picks) {
    if (space <= 0 || selected.size >= 6) break;
    include(i);
    if (!selected.has(i)) continue;
    // A button, progress message and final status may have arrived in
    // successive frames. Keep that update even when the subject isn't
    // repeated. Stop at a new unrelated field rather than crossing panels.
    for (let p = i+1; p < Math.min(i+5, parts.length); p++) {
      if (outcome.test(parts[p])) include(p);
      else if (field.test(parts[p]) && !hits[p].size) break;
    }
    for (const p of [i+1, i-1]) {
      if (p < 0 || p >= parts.length) continue;
      if (field.test(parts[p]) && !hits[p].size && !outcome.test(parts[p])) continue;
      include(p);
    }
  }
  let previous = -1, result = "";
  for (const i of [...selected].sort((a,b)=>a-b)) {
    const gap = previous+1 !== i ? (result ? "\n…\n" : "… ") : result ? spans[2*i-1] : "";
    const next = gap + parts[i];
    if (result.length + next.length > limit) return prefix(result + next, limit);
    result += next;
    previous = i;
  }
  return previous < parts.length - 1 && result.length < limit ? result + "…" : result;
}
