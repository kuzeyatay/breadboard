// Humanizer scores and preservation warnings, derived on the server.
//
// Two jobs. Score both versions, and turn the service's warning codes into
// sentences a reader can act on.
//
// The scorer (since 2026-12-02) is the humanizer service's local AI-text
// detector, desklib/ai-text-detector-v1.01: a trained classifier whose score is
// shown as "AI likelihood" 0-100 (its probability that the text is machine
// written). It replaced `lib/prose-score`, a pattern count that often read the
// same before and after a genuine improvement. Measured on this machine, the
// detector scored human essay excerpts 3-17 and AI-styled drafts 100.
//
// prose-score remains only as the fallback when the detector cannot answer
// (still downloading, service down) and for old stored versions; `scorer` says
// which one produced a number. Either way the score is one model's opinion, not
// evidence of authorship, and the preservation gate, not the score, decides
// whether a rewrite is safe.

import { scoreProse, type ProseScore } from "../prose-score/index.ts";
import type { HumanizerDetectorReport, HumanizerWarning } from "./service.ts";
import type { HumanizerScoreSummary } from "./review-types.ts";

export interface ProseScoreSummary {
  score: number;
  band: string;
  confidence: "high" | "medium" | "low";
  patternScore: number;
  uniformityScore: number;
  topPatterns: { id: string; count: number; note?: string }[];
}

function summarize(analysis: ProseScore): ProseScoreSummary {
  return {
    score: analysis.score,
    band: analysis.band,
    confidence: analysis.confidence,
    patternScore: analysis.patternScore,
    uniformityScore: analysis.uniformityScore,
    topPatterns: analysis.topPatterns.slice(0, 5),
  };
}

/**
 * Score one version of the text.
 *
 * Breadboard's normal masking and profile: this is chat and garden Markdown, so
 * code fences, LaTeX, wikilinks and anchors must not be scored as though
 * somebody wrote them as sentences.
 */
export function scoreForReview(text: string): ProseScoreSummary {
  return summarize(scoreProse(text));
}

export type ReviewScorer = "detector" | "pattern";

export interface ReviewScores {
  /** Which scorer produced these numbers. */
  scorer: ReviewScorer;
  original: ProseScoreSummary;
  rewrite: ProseScoreSummary;
  /** Negative is an improvement. Reported honestly either way. */
  delta: number;
  /** The integer-valued rule set could not measure a difference. */
  tied: boolean;
  worsened: boolean;
}

function detectorSummary(probability: number): ProseScoreSummary {
  const score = Math.round(probability * 100);
  return {
    score,
    band: score >= 80 ? "likely AI" : score >= 50 ? "possibly AI" : score >= 20 ? "mixed" : "likely human",
    confidence: score >= 90 || score <= 10 ? "high" : "medium",
    patternScore: score,
    uniformityScore: 0,
    topPatterns: [],
  };
}

/**
 * Score both versions. With a detector report that scored both sides, the
 * numbers are the detector's AI likelihood (0-100); otherwise prose-score.
 */
export function scoreReview(
  original: string,
  rewritten: string,
  detector?: HumanizerDetectorReport | { original: number | null; rewrite: number | null } | null,
): ReviewScores {
  const detected =
    detector && detector.original !== null && detector.rewrite !== null
      ? { original: detector.original, rewrite: detector.rewrite }
      : null;
  const before = detected ? detectorSummary(detected.original) : scoreForReview(original);
  const after = detected ? detectorSummary(detected.rewrite) : scoreForReview(rewritten);
  return {
    scorer: detected ? "detector" : "pattern",
    original: before,
    rewrite: after,
    delta: after.score - before.score,
    tied: after.score === before.score,
    // A rewrite that scores worse is still offered — it may read better to a
    // person, and the score is noisy on short passages. It is labelled, not
    // hidden, and never auto-rejected.
    worsened: after.score > before.score,
  };
}

export function summarizeReviewScores(scores: ReviewScores): HumanizerScoreSummary {
  return {
    scorer: scores.scorer,
    original: scores.original.score,
    rewrite: scores.rewrite.score,
    delta: scores.delta,
    tied: scores.tied,
    worsened: scores.worsened,
  };
}

export interface RewriteIntegrityReview {
  passed: boolean;
  issues: string[];
}

function markdownLineSignature(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line): string[] => {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) return ["fence"];
    const heading = /^(#{1,6})\s+/.exec(trimmed);
    if (heading) return [`heading:${heading[1].length}`];
    if (/^\*\*[^*\n]+\*\*$/.test(trimmed)) return ["strong-heading"];
    if (/^>\s?/.test(trimmed)) return ["quote"];
    if (/^[-+*]\s+/.test(trimmed)) return ["bullet"];
    if (/^\d+[.)]\s+/.test(trimmed)) return ["numbered"];
    return [];
  });
}

function paragraphs(text: string): string[] {
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

function firstLetter(text: string): string | null {
  const stripped = text
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\*\*/, "")
    .replace(/^>\s?/, "")
    .replace(/^[-+*]\s+/, "")
    .replace(/^\d+[.)]\s+/, "");
  return stripped.match(/\p{L}/u)?.[0] ?? null;
}

function isUppercaseLetter(value: string): boolean {
  return value.toLocaleUpperCase() === value && value.toLocaleLowerCase() !== value;
}

function isLowercaseLetter(value: string): boolean {
  return value.toLocaleLowerCase() === value && value.toLocaleUpperCase() !== value;
}

/**
 * Catch cheap-but-destructive failures before an automatic rewrite is adopted.
 * These are preservation checks, not style opinions: paragraph boundaries,
 * Markdown framing, and a paragraph that suddenly starts with a truncated
 * lowercase token must not move under a standing preference.
 */
export function reviewRewriteIntegrity(
  original: string,
  rewritten: string,
): RewriteIntegrityReview {
  const issues: string[] = [];
  const originalParagraphs = paragraphs(original);
  const rewrittenParagraphs = paragraphs(rewritten);

  if (originalParagraphs.length !== rewrittenParagraphs.length) {
    issues.push("Paragraph structure changed.");
  }
  if (
    JSON.stringify(markdownLineSignature(original)) !==
    JSON.stringify(markdownLineSignature(rewritten))
  ) {
    issues.push("Markdown structure changed.");
  }
  if ((original.match(/\*\*/g) ?? []).length !== (rewritten.match(/\*\*/g) ?? []).length) {
    issues.push("Markdown emphasis markers changed.");
  }
  if ((original.match(/`/g) ?? []).length !== (rewritten.match(/`/g) ?? []).length) {
    issues.push("Code-span markers changed.");
  }

  if (originalParagraphs.length === rewrittenParagraphs.length) {
    const truncatedStart = originalParagraphs.some((paragraph, index) => {
      const before = firstLetter(paragraph);
      const after = firstLetter(rewrittenParagraphs[index]);
      return Boolean(before && after && isUppercaseLetter(before) && isLowercaseLetter(after));
    });
    if (truncatedStart) {
      issues.push("A paragraph appears to start with a truncated word.");
    }
  }

  return { passed: issues.length === 0, issues };
}

const WARNING_SENTENCES: Record<string, string> = {
  placeholder_lost: "a protected fragment (a link, a number, a code span) did not come back intact",
  literal_removed: "a fact the original stated was missing from the rewrite",
  literal_invented: "the rewrite introduced a value the original did not contain",
  length_out_of_bounds: "the rewrite was much shorter or much longer than the original",
  repeated_text: "the rewrite repeated itself",
  empty_rewrite: "the rewrite came back empty",
  invalid_unicode: "the rewrite contained characters that do not belong in prose",
  structure_changed: "the rewrite changed the formatting of the section",
  sentence_boundary_lost:
    "the rewrite ran sentences together or dropped a closing full stop",
  truncated_word: "the rewrite appears to start in the middle of a word",
  document_structure_changed: "the rewritten document no longer has the same structure",
  document_literal_removed: "a fact in the document was missing after the rewrite",
  document_literal_invented: "the rewritten document contained a value the original did not",
  unresolved_placeholder: "an internal marker survived into the rewritten text",
  meaning_changed: "the rewrite changed what the original claimed",
  style_regressed: "the rewrite added a machine-writing tell the original did not have",
  meta_commentary: "the rewrite talked about the text instead of rewriting it",
};

const KIND_NAMES: Record<string, string> = {
  url: "a link",
  email: "an email address",
  path: "a file path",
  flag: "a command-line flag",
  percent: "a percentage",
  currency: "an amount of money",
  date: "a date",
  time: "a time",
  version: "a version number",
  citation: "a citation",
  footnote: "a footnote",
  handle: "a handle",
  hashtag: "a hashtag",
  measurement: "a measurement",
  acronym: "an acronym",
  quote: "a quoted passage",
  number: "a number",
  name: "a name",
  negation: "a negation",
  hedge: "a hedge such as could or may",
  rating: "a rating",
  em_dash: "an em dash",
  hype: "hype words",
};

export interface ReviewWarnings {
  /** The one line shown without expanding anything. Null when nothing to say. */
  headline: string | null;
  /** One sentence per distinct reason, safe to show. */
  details: string[];
}

/**
 * Turn warning codes into sentences.
 *
 * Codes and category names only. The service deliberately never sends the
 * literals themselves, so there is nothing here that could leak a fragment of
 * the user's text into a tooltip, and nothing that names a service path, a port
 * or an internal module.
 */
export function describeWarnings(
  warnings: readonly HumanizerWarning[],
  revertedChunks: number,
): ReviewWarnings {
  const details: string[] = [];
  const seen = new Set<string>();
  for (const warning of warnings) {
    const base = WARNING_SENTENCES[warning.code];
    if (!base) continue;
    const kinds = warning.kinds
      .map((kind) => KIND_NAMES[kind])
      .filter((name): name is string => Boolean(name));
    const sentence = kinds.length > 0 ? `${base} (${kinds.join(", ")})` : base;
    const capitalized = sentence.charAt(0).toUpperCase() + sentence.slice(1) + ".";
    if (seen.has(capitalized)) continue;
    seen.add(capitalized);
    details.push(capitalized);
  }

  const headline =
    revertedChunks > 0
      ? revertedChunks === 1
        ? "1 section kept its original wording because the model's alternative did not pass the safety checks."
        : `${revertedChunks} sections kept their original wording because the model's alternatives did not pass the safety checks.`
      : null;

  return { headline, details };
}
