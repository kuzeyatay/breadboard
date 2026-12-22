// A misspelled long word often has no exact hit even when another word
// or the embedding has already found the right passage. Use a single
// unambiguous spelling from those passages as a ranking hint. This never
// edits the request, replaces a symbol or widens the search scope.
function oneKey(a: string, b: string) {
  if (a.length < b.length) return oneKey(b, a);
  if (a.length - b.length > 1 || a[0] !== b[0] || a === b) return false;
  let i = 1;
  while (i < b.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i + 1) === b.slice(i);
  if (a[i] === b[i+1] && a[i+1] === b[i]) return a.slice(i + 2) === b.slice(i + 2);
  if (a.slice(i + 1) !== b.slice(i + 1)) return false;
  return ["qwertyuiop","asdfghjkl","zxcvbnm"].some(row =>
    row.includes(a[i] + b[i]) || row.includes(b[i] + a[i]));
}

export function passageSpelling(query: string, missing: string[], passages: Iterable<string>): string | undefined {
  if (query.length > 300 || /["“”`\\=^_]/.test(query)) return;
  const wanted = missing.filter(s => /^[a-z]{6,23}$/.test(s) && new RegExp(`\\b${s}\\b`).test(query));
  if (!wanted.length || wanted.length > 2) return;
  const stem = (word: string) => /[^s]s$/.test(word) ? word.slice(0,-1) : word;
  const keys = wanted.map(stem);
  let candidate: string | undefined;
  for (const passage of passages) {
    for (const match of passage.matchAll(/\b[a-zA-Z]{7,24}\b/g)) {
      if (!keys.some(k => k[0] === match[0][0].toLowerCase() && Math.abs(k.length-match[0].length)<=2)) continue;
      const word = stem(match[0].toLowerCase());
      if (word===candidate || !keys.some(k => oneKey(k,word))) continue;
      if (candidate) return;
      candidate = word;
    }
  }
  return candidate;
}
