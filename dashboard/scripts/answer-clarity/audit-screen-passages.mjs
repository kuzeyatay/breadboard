// Local, read-only test of passage selection after a screen hit. Use synthetic
// search terms from the hit itself. Never emit text, terms, titles or timestamps.
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { getEncoding } from "js-tiktoken";
import { historySearchTerms, excerpt } from "../../src/lib/conversations/history-passage.ts";
import { isSensitiveMemoryText } from "../../src/lib/conversations/memory-privacy.ts";
import { screenPassage } from "../../src/lib/recall/screen-passage.ts";

const { values } = parseArgs({options: { db:{type:"string"}, user:{type:"string"}, until:{type:"string"} }});
if (!values.db || !/^[1-9]\d*$/.test(values.user ?? "") || !values.until?.endsWith("Z") || !Number.isFinite(Date.parse(values.until))) {
  throw Error("Provide --db <local SQLite file> --user <numeric id> --until <UTC instant ending in Z>");
}

function choose(lines) {
  const words = lines.map(historySearchTerms);
  const counts = new Map();
  for (const word of words.flat()) counts.set(word, (counts.get(word) ?? 0) + 1);
  const eligible = lines.flatMap((line,i) => {
    const terms = words[i].filter(word => word.length >= 4 && counts.get(word) === 1);
    return terms.length >= 2 && line.length <= 260 ? [{i, terms:terms.slice(0,2)}] : [];
  });
  return eligible[Math.floor(eligible.length * 0.6)];
}

const enc = getEncoding("o200k_base");
const metric = () => ({ bothTerms:0, fullLine:0, nextLine:0, distantEnd:0, tokens:0 });
const report = { segments:0, eligible:0, hasNext:0, hasDistantEnd:0, general:metric(), focused:metric() };
const db = new DatabaseSync(values.db, { readOnly:true });
try {
  const segments = db.prepare(`SELECT text FROM activity_memory_segments
    WHERE user_id = ? AND length(text) > 600 AND julianday(ended_at) < julianday(?)`);
  for (const {text} of segments.iterate(Number(values.user),values.until)) {
    report.segments++;
    if (isSensitiveMemoryText(text)) continue;
    const lines = text.trim().split(/\r?\n+/).map(s => s.trim()).filter(Boolean);
    const probe = choose(lines);
    if (!probe) continue;
    const {i,terms} = probe;
    report.eligible++;
    report.hasNext += Number(i+1 < lines.length);
    report.hasDistantEnd += Number(i+2 < lines.length);
    for (const [totals,shown] of [[report.general,excerpt(text,terms,2_000)], [report.focused,screenPassage(text,terms,1_000)]]) {
      const covered = new Set(shown.split(/\r?\n+/).flatMap(historySearchTerms));
      totals.bothTerms += Number(terms.every(term => covered.has(term)));
      totals.fullLine += Number(shown.includes(lines[i]));
      totals.nextLine += Number(i+1 < lines.length && shown.includes(lines[i+1]));
      totals.distantEnd += Number(i+2 < lines.length && shown.endsWith(lines.at(-1)));
      totals.tokens += enc.encode(shown,[],[]).length;
    }
  }
} finally { db.close(); }
console.log(JSON.stringify(report,null,2));
