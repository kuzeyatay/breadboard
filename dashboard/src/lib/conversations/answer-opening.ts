// Deterministic tidying of how a finished chat answer opens. No model call:
// two habits that make an answer read like a document instead of a reply are
// removed from the text before it is shown and saved.
//
// 1. A stage direction before a note the user asked for ("I'd write:", "You
//    could write this in your notebook:"). The note is the answer.
// 2. A single heading on top of a short answer.
//
// Bold is never touched: the user wants it for vectors, symbols and key terms.
//
// Anything else is left alone, including answers that open with code, a table,
// a list or a quote the user asked for, and answers with several headings
// (a document the user requested keeps its structure).

const NOTE_OPENER =
  /^\s*(?:(?:i['’]d|i would|you could|you can|you might) (?:write|note|put)(?: (?:it|this|that))?(?: down)?(?: like this)?(?: in your (?:notebook|notes))?|here['’]s (?:a|the) (?:note|version) for your (?:notebook|notes))\s*:\s*/i;
const SHORT_ANSWER_WORDS = 300;

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function capitalise(text: string): string {
  return text.replace(/^(\s*(?:>\s*)?)([a-z])/, (_match, lead: string, first: string) => lead + first.toUpperCase());
}

export function tidyAnswerOpening(answer: string): string {
  if (!answer.trim() || /^\s*(```|\||<)/.test(answer)) return answer;
  let text = answer;

  const opener = NOTE_OPENER.exec(text);
  if (opener && text.slice(opener[0].length).trim()) {
    text = capitalise(text.slice(opener[0].length).replace(/^\s+/, ""));
  }

  // One heading, first line, short answer: drop the heading line.
  const headings = text.match(/^#{1,6}\s.*$/gm) ?? [];
  if (headings.length === 1 && /^\s*#{1,6}\s/.test(text) && wordCount(text) < SHORT_ANSWER_WORDS) {
    const rest = text.replace(/^\s*#{1,6}\s.*(?:\r?\n)+/, "");
    if (rest.trim()) text = rest;
  }

  return text;
}
