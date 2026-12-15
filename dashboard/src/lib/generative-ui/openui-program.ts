// Pure checks for generated interactive answers: the local gate that skips
// turns no view can help, and the OpenUI Lang validator used for repair.
// Kept free of the database so it can be tested and reused on its own.

import { createParser } from "@openuidev/lang-core";
import { OPENUI_LIBRARY_SCHEMA, OPENUI_ROOT } from "../openui/generated/library-schema.ts";
import { withPlotSchema } from "../openui/plot-schema.ts";
import { withMathSchema } from "../openui/math-functions.ts";
import { MAX_OPENUI_PROGRAM } from "./contracts.ts";
import { isLiteralDefault, liftComputedState, STATE_DECLARATION } from "./openui-state-lift.ts";

import { extractPlacement, paragraphAnchor, withoutPlacementLine } from "./openui-placement.ts";

export { liftComputedState, extractPlacement, paragraphAnchor };

// The user said, in words, that they want text: "no widgets", "dont build anything", "text only".
const NO_VISUALS = /\b(?:no|without|skip|omit|don['’]?t|do not)\s+(?:(?:include|use|show|add|generate|create)\s+)?(?:(?:any|a|an|the|extra)\s+)?(?:widgets?|cards?|visuals?|ui|interactive|charts?|images?|pictures?|photos?|diagrams?|figures?|drawings?|companions?)\b|\b(?:don['’]?t|do not)\s+(?:build|make|draw|create|show|add)\s+(?:me\s+)?(?:anything|any|a\b)|\b(?:text|words)\s+only\b|\bjust\s+(?:text|words|explain)\b/i;

const SMALL_TALK = /^(?:hi|hey|hello|thanks?|thank you|ok(?:ay)?|cool|nice|great|yes|no|sure|bye|good (?:morning|night|evening))\b[\s!.?]*$/i;

/** Before the answer exists: skip turns no companion could help from the question alone. */
export function questionGate(question: string): { ok: boolean; reason?: string } {
  const text = question.trim();
  if (text.length < 8) return { ok: false, reason: "short_question" };
  if (SMALL_TALK.test(text)) return { ok: false, reason: "small_talk" };
  if (NO_VISUALS.test(text)) return { ok: false, reason: "user_declined" };
  return { ok: true };
}

export function interactiveGate(question: string, answer: string): { ok: boolean; reason?: string } {
  const text = answer.trim();
  if (text.length < 160) return { ok: false, reason: "short_answer" };
  if (NO_VISUALS.test(question)) return { ok: false, reason: "user_declined" };
  const code = (text.match(/```[\s\S]*?```/g) ?? []).join("").length;
  if (code > text.length * 0.35) return { ok: false, reason: "code_answer" };
  return { ok: true };
}

let parser: ReturnType<typeof createParser> | null = null;

function openUiParser() {
  parser ??= createParser(withMathSchema(withPlotSchema(OPENUI_LIBRARY_SCHEMA)), Array.isArray(OPENUI_ROOT) ? OPENUI_ROOT[0] : OPENUI_ROOT);
  return parser;
}

/** True when the program parses to something drawable, errors aside. */
export function openUiProgramRenders(program: string): boolean {
  const result = openUiParser().parse(program);
  return Boolean(result.root) && !result.meta.incomplete;
}

export function validateOpenUiProgram(program: string): { ok: boolean; errors: string[] } {
  if (!program.trim()) return { ok: false, errors: ["The program is empty."] };
  if (program.length > MAX_OPENUI_PROGRAM) return { ok: false, errors: [`The program is longer than ${MAX_OPENUI_PROGRAM} characters; make it smaller.`] };
  const result = openUiParser().parse(program);
  const errors = [
    ...(result.root ? [] : ["There is no `root = Col(...)` statement."]),
    ...(result.meta.incomplete ? ["The program is cut off before its end."] : []),
    ...result.meta.errors.map((error) => error.message),
    ...result.meta.unresolved.map((name) => `\`${name}\` is used but never defined.`),
    ...result.meta.orphaned.map((name) => `\`${name}\` is defined but never referenced, so it will not render.`),
    ...computedStateErrors(program),
  ];
  return { ok: errors.length === 0, errors: errors.slice(0, 12) };
}

/** Model output sometimes arrives fenced or with a sentence before it. */
export function extractProgram(raw: string): string {
  const fenced = raw.match(/```[a-z-]*\n([\s\S]*?)```/i);
  const text = withoutPlacementLine(fenced ? fenced[1] : raw);
  const start = text.search(/^\s*root\s*=/m);
  return liftComputedState((start > 0 ? text.slice(start) : text).trim());
}

/** `$x = <expression>` left after lifting: a bound control's default that is computed. */
function computedStateErrors(program: string): string[] {
  return program.split("\n").flatMap((line) => {
    const match = line.match(STATE_DECLARATION);
    return match && !isLiteralDefault(match[3])
      ? [`\`$${match[2]}\` is given a computed default (${match[3].slice(0, 60)}); $variable defaults must be literals. Use a plain statement without $ for values computed from other state.`]
      : [];
  });
}

export function extractJson(raw: string): unknown {
  const fenced = raw.match(/```(?:json)?\n([\s\S]*?)```/i);
  const text = (fenced ? fenced[1] : raw).trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object");
  return JSON.parse(text.slice(start, end + 1));
}

export function programTitle(program: string, fallback: string): string {
  const match = program.match(/\bTitle\(\s*"((?:[^"\\]|\\.){1,160})"/);
  const title = match ? match[1].replace(/\\"/g, '"') : fallback;
  return title.trim().slice(0, 160) || "Interactive answer";
}

