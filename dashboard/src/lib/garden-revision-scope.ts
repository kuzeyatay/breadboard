// A request to shorten one paragraph, or to remove all occurrences of
// a phrase, doesn't describe a shorter document. Check what the verb acts
// on. If a drastic replacement is ambiguous it can still go through review.
const work = String.raw`(?:(?:the|this|that|my|our) )?(?:(?:entire|whole|full|current|original) )?(?:page|document|essay|chapter|article|draft|note|text|body|contents?|file|explanation|report|write-up|lesson|paper)`;
const target = String.raw`(?:${work}|it|this|that|everything)`;
const boundary = String.raw`(?=$|[.,!?:;]| (?:to|into|in|for|by|as|with|down|a bit|please|and|so|while|without|under)\b)`;
const generalCut = [
  new RegExp(String.raw`\b(?:shorten|condense|summari[sz]e|abridge|compress|trim|cut down)(?: ${target})?${boundary}`),
  new RegExp(String.raw`\b(?:make|keep) ${target} (?:much |a lot )?(?:short|shorter|brief)\b`),
  new RegExp(String.raw`\b(?:delete|remove|drop|replace|clear|erase|discard|overwrite|cut) (?:${target}|all(?: of)?(?: ${target})?)${boundary}`),
  new RegExp(String.raw`\b(?:convert|turn|reduce|rewrite|rework|transform|render) ${target} (?:into|to|as) (?:a |an )?(?:short |brief )?(?:summary|abstract|outline|cheat sheet)\b`),
  /\b(?:start (?:over|from scratch)|cut (?:it|this|that) down)(?=$|[.,!?:;])/,
];
const lengthTarget = new RegExp(String.raw`\b(?:shorten|condense|cut|reduce|limit|trim|compress|rewrite|keep|summari[sz]e|make|write)(?: ${target})? (?:down )?(?:to |in |with |under |within |at most |no more than |limit of )?(?:\d[\d,]*|one|two|three)[ -](?:words?|lines?|paragraphs?|sentences?|pages?)\b`);

// Only the originating request can explain a large cut. The note, the
// agent's rationale and the proposed replacement can all quote instructions.
function requestedCut(request: string): boolean {
  const task = request.slice(0, 1200).split(/\n\s*\n|\x60{3}/, 1)[0].toLowerCase()
    .replace(/[‘’]/g, "'").replace(/"[^"]*"|“[^”]*”|\x60[^\x60]*\x60|(?:^|\s)'[^']+'(?=\W|$)/g, " ").replace(/\s+/g, " ").trim();
  if (/\b(?:without|never|don'?t|do not|avoid|no|shouldn'?t|not)\b.{0,48}\b(?:short\w*|summar\w*|delet\w*|remov\w*|cut\w*|omit\w*|condens\w*|los\w*|trim\w*|replac\w*)\b/.test(task)
      || /\b(?:keep|preserve|retain|restore) (?:all\b|every\w*\b|(?:the )?(?:full|entire|original) (?:content|length|detail|scope))/.test(task)) return false;
  return generalCut.some(pattern => pattern.test(task)) || lengthTarget.test(task);
}

/**
 * Catch a summary substituted for a long work before an automatic save.
 * The caller supplies the actual leased bodies, after applying any patch.
 * Small, local edits and edits accepted through review use the normal path.
 */
export function unexpectedGardenCut(request: string, previous: string, revised: string): string | undefined {
  if (previous.length < 4000) return;
  const before = previous.replace(/\s+/g, "").length;
  const after = revised.replace(/\s+/g, "").length;
  if (before < 3200 || after >= before * 0.8) return;
  let reason: string | undefined;
  if (after < before * 0.5) {
    reason = `The edit reduces ${before} non-space characters to ${after}.`;
  } else {
    // A long replacement can still erase the bulk of a technical worked
    // example. Check for wholesale loss, allowing ordinary reformatting.
    const blocks = (text: string) => (text.match(/^\s*(?:\$\$|\\\[|!\[|\|[ :]*---|\x60{3}\S)/gm) ?? []).length;
    const oldBlocks = blocks(previous);
    if (oldBlocks >= 8 && blocks(revised) < oldBlocks * 0.25) {
      reason = "The edit removes most math, figure, table or code blocks while shortening the text.";
    }
  }
  if (reason && !requestedCut(request)) {
    return `Nothing was saved. ${reason} Preserve the full explanation with targeted edits. For an intentional cut, use reviewOnly to propose it.`;
  }
}
