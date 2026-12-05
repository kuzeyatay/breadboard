// The /humanize loop, run by the server for the automatic paths.
//
// Since 2026-12-02 there is no local rewriting model. The /humanize skill has
// the agent write a rewrite and loop on `humanize_check`; this module runs the
// same loop for the paths nobody is typing into: the "Rewrite naturally"
// switch on chat answers, artifacts and garden notes, and Learn's post-build
// pass. A language model (the user's chosen model, through the local ChatMock
// endpoint) writes the rewrite; the humanizer service's /check judges it; the
// model revises only the paragraphs the check lists; it stops when the check
// is done or after three checks.
//
// Automatic adoption has no person reading the result, so it is stricter than
// the skill: a paragraph is kept only in a version with no fact, style or
// structure flag, and a meaning flag (negation, hedge) must have been shown to
// the model and confirmed. Anything else keeps the original paragraph.

import { DEFAULT_MODEL } from "../ai-models.ts";
import { localChatmockBaseUrl, normalizeChatmockBaseUrl } from "../chatmock-server.ts";
import { humanizerTimeoutMs } from "./config.ts";
import type {
  HumanizerCheckReport,
  HumanizerCheckResult,
  HumanizerResult,
} from "./service.ts";

export const MAX_CHECKS = 3;
/** Blocks shorter than this are labels or captions; they are left alone. */
const MIN_BLOCK_WORDS = 8;

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export interface HumanizeLoopInput {
  requestId: string;
  text: string;
  model?: string | null;
  signal?: AbortSignal;
  /** Injected in tests. */
  fetcher?: Fetcher;
  check: (input: { original: string; rewrite: string; signal?: AbortSignal }) => Promise<HumanizerCheckResult>;
  env?: NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------
// Blocks. Mirrors humanizer-service/breadboard_humanizer/checker.py `blocks`
// so paragraph N here is paragraph N in the check report, and keeps every byte
// outside the rewritten blocks.
// ---------------------------------------------------------------------------

export interface Block {
  start: number;
  end: number;
  kind: "prose" | "code" | "heading" | "table";
  text: string;
  rewritable: boolean;
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s*#{1,6}\s/;
const TABLE = /^\s*\|/;

function lineSignature(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (/^>\s?/.test(trimmed)) return "quote";
      if (/^[-+*]\s+/.test(trimmed)) return "bullet";
      if (/^\d+[.)]\s+/.test(trimmed)) return "numbered";
      return "line";
    })
    .join(",");
}

export function splitBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines: { start: number; end: number; text: string }[] = [];
  let offset = 0;
  for (const raw of text.split("\n")) {
    lines.push({ start: offset, end: offset + raw.length, text: raw.replace(/\r$/, "") });
    offset += raw.length + 1;
  }
  let current: typeof lines = [];
  let inFence = false;
  const flush = () => {
    const meaningful = current.filter((line) => line.text.trim());
    if (meaningful.length) {
      const first = meaningful[0];
      const last = meaningful[meaningful.length - 1];
      const body = text.slice(first.start, last.end).replace(/\r$/, "");
      const firstText = first.text.trimStart();
      const kind: Block["kind"] = FENCE.test(firstText)
        ? "code"
        : HEADING.test(firstText) && meaningful.length === 1
          ? "heading"
          : TABLE.test(firstText)
            ? "table"
            : "prose";
      const rewritable =
        kind === "prose" &&
        !HEADING.test(firstText) &&
        !/^\s*(\$\$|<|\[\^?[^\]]+\]:)/.test(firstText) &&
        body.split(/\s+/).filter(Boolean).length >= MIN_BLOCK_WORDS;
      blocks.push({ start: first.start, end: first.start + body.length, kind, text: body, rewritable });
    }
    current = [];
  };
  for (const line of lines) {
    if (FENCE.test(line.text)) {
      if (inFence) {
        current.push(line);
        inFence = false;
        flush();
        continue;
      }
      flush();
      inFence = true;
      current.push(line);
      continue;
    }
    if (inFence) {
      current.push(line);
      continue;
    }
    if (!line.text.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

export function assemble(original: string, blocks: Block[], replacements: Map<number, string>): string {
  let out = "";
  let cursor = 0;
  blocks.forEach((block, index) => {
    out += original.slice(cursor, block.start);
    const replacement = replacements.get(index);
    out += replacement ?? original.slice(block.start, block.end);
    cursor = block.end;
  });
  return out + original.slice(cursor);
}

/** A returned paragraph is usable only if it keeps its block shape. */
function usableReplacement(block: Block, candidate: string): string | null {
  const text = candidate.replace(/\r\n/g, "\n").trim();
  if (!text || /\n\s*\n/.test(text)) return null;
  if (lineSignature(text) !== lineSignature(block.text)) return null;
  if (FENCE.test(text) || HEADING.test(text)) return null;
  return text;
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

export const HUMANIZE_LOOP_SYSTEM_PROMPT = [
  "You rewrite the user's prose so it reads like a person wrote it. Same meaning, same facts, same register.",
  "Keep every number, date, name, quotation, link, citation, code span, formula and rating exactly as written; a full name stays a full name (never shorten it to an acronym). Never add a fact. Keep hedges (could, may, might, likely) and negations meaning what they meant: \"could be useful\" must not become \"is useful\", \"fits well\" must not become \"too small\".",
  "What reads human: lead with the point; cut signposting (\"It is important to note that\", \"In today's fast-paced world\", \"plays a crucial role\") and summary closers; vary sentence length hard, a short sentence next to a long one; change the structure, not just the words (reorder within the paragraph, merge two sentences, split one); plain concrete words; contractions where the register allows; no stacked However/Furthermore/Moreover openers; no \"not only ... but also\"; no hype the author did not write; no em dashes; no new bold or italics.",
  "Keep the author's spelling (British stays British) and Markdown: list items stay list items with the same markers and count, blockquotes stay blockquotes, inline code and links unchanged.",
  "Answer only with the requested paragraphs, each as <p id=\"N\">text</p>, nothing else. A paragraph stays on its own; never add blank lines inside one.",
].join("\n\n");

function parseParagraphs(raw: string): Map<number, string> {
  const found = new Map<number, string>();
  for (const match of raw.matchAll(/<p id="?(\d+)"?>([\s\S]*?)<\/p>/g)) {
    found.set(Number(match[1]), match[2].trim());
  }
  return found;
}

class LoopModelError extends Error {
  readonly reason: "timeout" | "cancelled" | "inference_failed";

  constructor(reason: "timeout" | "cancelled" | "inference_failed", message: string) {
    super(message);
    this.reason = reason;
  }
}

async function complete(input: HumanizeLoopInput, user: string): Promise<string> {
  const controller = new AbortController();
  const forward = () => controller.abort(new Error("cancelled"));
  if (input.signal?.aborted) forward();
  else input.signal?.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("timeout")), humanizerTimeoutMs(input.env));
  timer.unref?.();
  try {
    const base =
      normalizeChatmockBaseUrl(input.env?.OPENAI_LOCAL_BASE_URL) ??
      normalizeChatmockBaseUrl(localChatmockBaseUrl()) ??
      localChatmockBaseUrl();
    const response = await (input.fetcher ?? fetch)(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}`,
      },
      body: JSON.stringify({
        model: input.model || DEFAULT_MODEL,
        messages: [
          { role: "system", content: HUMANIZE_LOOP_SYSTEM_PROMPT },
          { role: "user", content: user },
        ],
        stream: false,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new LoopModelError("inference_failed", `The model answered ${response.status}.`);
    }
    const payload = (await response.json()) as { choices?: { message?: { content?: string | null } }[] };
    return payload.choices?.[0]?.message?.content ?? "";
  } catch (error) {
    if (error instanceof LoopModelError) throw error;
    if (input.signal?.aborted) throw new LoopModelError("cancelled", "The rewrite was cancelled.");
    if (controller.signal.aborted) throw new LoopModelError("timeout", "The rewrite took too long and was stopped.");
    throw new LoopModelError("inference_failed", "The model could not be reached.");
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", forward);
  }
}

function firstRoundPrompt(blocks: Block[], ids: number[]): string {
  return [
    "Rewrite each paragraph below. Return every one.",
    "",
    ...ids.map((id) => `<p id="${id}">${blocks[id].text}</p>`),
  ].join("\n");
}

function revisionPrompt(
  blocks: Block[],
  current: Map<number, string>,
  report: HumanizerCheckReport,
  ids: number[],
): string {
  const target = Math.round(report.target * 100);
  const sections = ids.map((id) => {
    const paragraph = report.paragraphs[id];
    const score = paragraph?.aiLikelihood.rewrite;
    const notes = (paragraph?.flags ?? []).map(
      (flag) => `- ${flag.severity}: ${flag.message}${flag.values.length ? ` (${flag.values.join("; ")})` : ""}`,
    );
    if (score !== null && score !== undefined && score > report.target) {
      notes.push(`- AI likelihood ${Math.round(score * 100)} (target ${target} or lower): rewrite more deeply, changing its structure, not its claims.`);
    }
    return [
      `Paragraph ${id}`,
      `ORIGINAL: ${blocks[id].text}`,
      `YOUR REWRITE: ${current.get(id) ?? blocks[id].text}`,
      "CHECK:",
      ...notes,
    ].join("\n");
  });
  return [
    "A checker compared your rewrite with the original. Revise only these paragraphs.",
    "Fix every fact and style note: restore the exact value from the original, remove the em dash or hype.",
    "A meaning note is a lexical hint: if the claim still says what the original said, return your rewrite unchanged; if it moved, fix it.",
    "",
    ...sections,
    "",
    `Return each as <p id="N">text</p>: ${ids.join(", ")}.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

interface Candidate {
  text: string;
  score: number | null;
  blocking: boolean;
  meaning: boolean;
  order: number;
}

const BLOCKING = new Set(["fact", "style", "structure"]);

function recordCandidates(
  report: HumanizerCheckReport,
  current: Map<number, string>,
  history: Map<number, Candidate[]>,
  order: number,
) {
  for (const [id, text] of current) {
    const paragraph = report.paragraphs[id];
    if (!paragraph) continue;
    const list = history.get(id) ?? [];
    if (list.some((candidate) => candidate.text === text)) continue;
    list.push({
      text,
      score: paragraph.aiLikelihood.rewrite,
      blocking: paragraph.flags.some((flag) => BLOCKING.has(flag.severity)),
      meaning: paragraph.flags.some((flag) => flag.severity === "meaning"),
      order,
    });
    history.set(id, list);
  }
}

function best(candidates: Candidate[], confirmed: Set<string>): Candidate | null {
  const acceptable = candidates.filter(
    (candidate) => !candidate.blocking && (!candidate.meaning || confirmed.has(candidate.text)),
  );
  if (!acceptable.length) return null;
  return acceptable.reduce((winner, candidate) => {
    const a = winner.score ?? Number.POSITIVE_INFINITY;
    const b = candidate.score ?? Number.POSITIVE_INFINITY;
    if (a === b) return candidate.order > winner.order ? candidate : winner;
    return b < a ? candidate : winner;
  });
}

function failure(reason: Extract<HumanizerResult, { ok: false }>["reason"], detail: string): HumanizerResult {
  return { ok: false, reason, detail };
}

export async function runHumanizeLoop(input: HumanizeLoopInput): Promise<HumanizerResult> {
  const started = Date.now();
  const original = input.text;
  const blocks = splitBlocks(original);
  const ids = blocks.flatMap((block, index) => (block.rewritable ? [index] : []));
  const unchangedResult = (detector: HumanizerCheckReport | null): HumanizerResult => ({
    ok: true,
    ...rewriteShape(input, original, original, ids.length, 0, ids.length, detector, started),
  });
  if (!ids.length) return unchangedResult(null);

  const current = new Map<number, string>();
  const history = new Map<number, Candidate[]>();
  const confirmed = new Set<string>();
  const reviewed = new Set<number>();
  let checks = 0;
  let lastReport: HumanizerCheckReport | null = null;

  try {
    const first = parseParagraphs(await complete(input, firstRoundPrompt(blocks, ids)));
    for (const id of ids) {
      const usable = first.has(id) ? usableReplacement(blocks[id], first.get(id)!) : null;
      if (usable && usable !== blocks[id].text) current.set(id, usable);
    }
    if (!current.size) return unchangedResult(null);

    while (checks < MAX_CHECKS) {
      const checked = await input.check({
        original,
        rewrite: assemble(original, blocks, current),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      checks += 1;
      if (!checked.ok) {
        if (checks === 1) {
          return failure(checked.reason === "disabled" ? "disabled" : "unavailable", checked.detail);
        }
        break;
      }
      const report = checked.report;
      lastReport = report;
      recordCandidates(report, current, history, checks);
      const rewritable = new Set(ids);
      const revise = report.revise.filter((id) => rewritable.has(id) && current.has(id));
      const review = report.review.filter((id) => rewritable.has(id) && current.has(id) && !reviewed.has(id));
      if ((report.done && !review.length) || checks === MAX_CHECKS) break;
      const targets = [...new Set([...revise, ...review])].sort((a, b) => a - b);
      if (!targets.length) break;
      const answer = parseParagraphs(await complete(input, revisionPrompt(blocks, current, report, targets)));
      for (const id of targets) {
        const before = current.get(id);
        const usable = answer.has(id) ? usableReplacement(blocks[id], answer.get(id)!) : null;
        if (review.includes(id)) {
          reviewed.add(id);
          // Shown its meaning flag and returned unchanged: the model confirmed it.
          if (usable === before && before !== undefined) confirmed.add(before);
        }
        if (usable && usable !== before) current.set(id, usable);
      }
    }
  } catch (error) {
    if (error instanceof LoopModelError) {
      if (!history.size) return failure(error.reason, error.message);
    } else {
      throw error;
    }
  }

  // Each paragraph's best version that passed, else its original.
  const chosen = new Map<number, string>();
  for (const id of ids) {
    const winner = best(history.get(id) ?? [], confirmed);
    if (winner) chosen.set(id, winner.text);
  }
  if (!chosen.size) return unchangedResult(lastReport);

  // One final check of exactly what will be returned: the scores the reader
  // sees, and a last safety net for anything the combination changed.
  let rewritten = assemble(original, blocks, chosen);
  let finalReport = lastReport;
  const verified = await input.check({ original, rewrite: rewritten, ...(input.signal ? { signal: input.signal } : {}) });
  if (verified.ok) {
    finalReport = verified.report;
    const unsafe = [...chosen.keys()].filter((id) =>
      verified.report.paragraphs[id]?.flags.some((flag) => BLOCKING.has(flag.severity)),
    );
    if (unsafe.length || verified.report.documentFlags.some((flag) => BLOCKING.has(flag.severity))) {
      for (const id of unsafe) chosen.delete(id);
      if (verified.report.documentFlags.some((flag) => BLOCKING.has(flag.severity))) chosen.clear();
      rewritten = assemble(original, blocks, chosen);
      const again = chosen.size
        ? await input.check({ original, rewrite: rewritten, ...(input.signal ? { signal: input.signal } : {}) })
        : null;
      finalReport = again?.ok ? again.report : null;
    }
  }
  return {
    ok: true,
    ...rewriteShape(input, original, rewritten, ids.length, chosen.size, ids.length - chosen.size, finalReport, started),
  };
}

function rewriteShape(
  input: HumanizeLoopInput,
  original: string,
  rewritten: string,
  total: number,
  changed: number,
  kept: number,
  report: HumanizerCheckReport | null,
  started: number,
) {
  const elapsed = Date.now() - started;
  return {
    requestId: input.requestId,
    status: "complete" as const,
    modelId: input.model || DEFAULT_MODEL,
    modelRevision: "",
    device: report?.detector.device ?? "",
    dtype: "",
    originalText: original,
    rewrittenText: rewritten,
    chunks: { total, rewritten: changed, reverted: kept },
    preservation: { passed: true, warnings: [] },
    timingMs: { load: 0, inference: elapsed, total: elapsed },
    detector:
      report && report.detectorAvailable
        ? {
            model: report.detector.model,
            revision: report.detector.revision,
            original: report.overall.original,
            rewrite: report.overall.rewrite,
          }
        : null,
  };
}
