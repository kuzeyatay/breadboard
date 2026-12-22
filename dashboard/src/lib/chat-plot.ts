import type { RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

// A short mathematical expression in the answer, sampled locally. Neither
// the chart nor the next turn needs generated SVG coordinates or a tool run.
type Formula = (x: number) => number;
type Series = { name: string; expression: string; samples: number[]; mark?: number };
export interface ChatPlot {
  xLabel: string;
  yLabel: string;
  min: number;
  max: number;
  at?: number;
  /** A steady level up to an event. Samples begin at the event itself. */
  before?: { until: number; level: number };
  lines: Series[];
}

const functions = new Map<string, Formula>([
  ["exp", Math.exp], ["sqrt", Math.sqrt], ["abs", Math.abs], ["ln", Math.log],
  ["log", Math.log], ["log10", Math.log10], ["log2", Math.log2],
  ["sin", Math.sin], ["cos", Math.cos], ["tan", Math.tan], ["atan", Math.atan],
  ["asin", Math.asin], ["acos", Math.acos], ["tanh", Math.tanh],
]);
const samples = 256;
export const MAX_CHAT_PLOTS = 8;

/** Inspect only top-level code nodes. CommonMark also emits code for an
 * unfinished fence and for examples quoted inside a longer fence. */
export function plotFence(node: RootContent, source: string): string | undefined {
  if (node.type !== "code" || node.lang !== "bb-plot" || node.meta) return;
  const start = node.position?.start.offset, end = node.position?.end.offset;
  if (start === undefined || end === undefined || end - start > 2112) return;
  const block = source.slice(start, end);
  const open = /^(`{3,}|~{3,})/.exec(block)?.[1];
  const close = /\n {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(block)?.[1];
  if (open && close?.startsWith(open)) return node.value;
}

/** The writer supplied the figure already. Avoid scheduling or publishing
 * a second one for the same answer, including after a worker restart. */
export function hasChatPlot(answer: string): boolean {
  if (!answer.includes("bb-plot")) return false;
  let remaining = MAX_CHAT_PLOTS;
  for (const node of fromMarkdown(answer).children) {
    const source = plotFence(node, answer);
    if (source === undefined) continue;
    if (readChatPlot(source)) return true;
    if (--remaining === 0) break;
  }
  return false;
}

const validNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const label = (s: unknown, limit = 42): s is string =>
  typeof s === "string" && Boolean(s.trim()) && s.length <= limit && !/[\p{Cc}\u202a-\u202e\u2066-\u2069<>]/u.test(s);

function invalid(): never {
  throw new Error("Invalid plot");
}

// Use the same precision limits for deciding a plot exists and for drawing
// it. Very narrow intervals far from zero would lose meaningful digits.
function validSpan(min: number, max: number) {
  const span = max - min;
  return span >= 1e-60 && span <= 1e60 && Math.max(Math.abs(min), Math.abs(max)) < span * 1e6;
}

export function plotRange(lines: ChatPlot["lines"], before?: ChatPlot["before"]) {
  const values = lines.flatMap(s => s.mark === undefined ? s.samples : [...s.samples, s.mark]);
  if (before) values.push(before.level);
  const low = Math.min(...values), high = Math.max(...values);
  const pad = low === high ? (Math.abs(low) || 1) * 0.15 : (high - low) * 0.055;
  return {
    bottom: low === 0 && high > 0 ? 0 : low - pad,
    top: high === 0 && low < 0 ? 0 : high + pad,
  };
}

// Arithmetic only. No JS evaluation, property lookup, user-defined functions
// or variable bindings. Bound the grammar and evaluation work per fence.
function formula(value: string): Formula {
  if (!value || value.length > 256) invalid();
  const parts = value.toLowerCase().replaceAll("−", "-").replaceAll("π", "pi").replaceAll("**", "^")
    .match(/(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[a-z][a-z0-9]*|\S/g);
  if (!parts || parts.length > 96) invalid();
  const tokens = parts;
  let i = 0;
  function expression(minBinding = 0): Formula {
    const token = tokens[i++];
    let left: Formula;
    if (token === "x") left = x => x;
    else if (token === "pi") left = () => Math.PI;
    else if (token === "e") left = () => Math.E;
    else if (token === "-" || token === "+") {
      const inner = expression(3);
      left = token === "-" ? x => -inner(x) : inner;
    } else if (token === "min" || token === "max") {
      if (tokens[i++] !== "(") invalid();
      const a = expression();
      if (tokens[i++] !== ",") invalid();
      const b = expression();
      if (tokens[i++] !== ")") invalid();
      const op = token === "min" ? Math.min : Math.max;
      left = x => {
        const first = a(x), second = b(x);
        if (!validNumber(first) || !validNumber(second)) invalid();
        return op(first, second);
      };
    } else if (token === "(" || functions.has(token)) {
      const fn = functions.get(token);
      if (fn && tokens[i++] !== "(") invalid();
      const arg = expression();
      if (tokens[i++] !== ")") invalid();
      left = fn ? x => fn(arg(x)) : arg;
    } else {
      const n = Number(token);
      if (!validNumber(n)) invalid();
      left = () => n;
    }
    for (;;) {
      const op = tokens[i];
      const binding = op === "^" ? 3 : op === "*" || op === "/" ? 2 : op === "+" || op === "-" ? 1 : 0;
      if (!binding || binding < minBinding) return left;
      ++i;
      const a: Formula = left;
      const b = expression(binding + (op === "^" ? 0 : 1));
      if (op === "^") left = x => a(x) ** b(x);
      else if (op === "*") left = x => a(x) * b(x);
      else if (op === "/") left = x => a(x) / b(x);
      else if (op === "+") left = x => a(x) + b(x);
      else left = x => a(x) - b(x);
    }
  }
  const result = expression();
  if (i !== tokens.length) invalid();
  return result;
}

/** One continuous function or a few named ones sharing a single scale. */
export function readChatPlot(source: string): ChatPlot | null {
  if (source.length > 2048) return null;
  try {
    const spec: Record<string, unknown> = JSON.parse(source);
    if (!spec || !Array.isArray(spec.x) || spec.x.length !== 3 ||
      Object.keys(spec).some(k => !["x", "y", "f", "at", "before"].includes(k))) return null;
    const [xLabel, min, max] = spec.x;
    const { y: yLabel, at, f } = spec;
    if (!label(xLabel) || !label(yLabel) || !validNumber(min) || !validNumber(max) ||
      !validSpan(min, max) ||
      (at !== undefined && (!validNumber(at) || at < min || at > max))) return null;
    // Represent a switch separately. Sampling a jump as a steep
    // continuous slope would suggest intermediate values never reached.
    let before: ChatPlot["before"];
    if (spec.before !== undefined) {
      if (!Array.isArray(spec.before) || spec.before.length !== 2) return null;
      const [until, level] = spec.before;
      if (!validNumber(until) || !validNumber(level) || !validSpan(min, until) || !validSpan(until, max)) return null;
      if (Math.min(until - min, max - until) < 0.02 * (max - min)) return null;
      before = { until, level };
    }
    const start = before?.until ?? min;
    const one = typeof f === "string";
    if (!one && (!f || typeof f !== "object" || Array.isArray(f))) return null;
    const entries: [string, unknown][] = one ? [["", f]] : Object.entries(f);
    if (!entries.length || entries.length > 3) return null;
    const lines = entries.map(([name, expression]) => {
      if ((!one && !label(name)) || typeof expression !== "string") invalid();
      const evaluate = formula(expression);
      const point = (x: number) => {
        const y = evaluate(x);
        if (!validNumber(y)) invalid();
        return y;
      };
      const values = Array.from({ length: samples + 1 }, (_, i) =>
        point(i === samples ? max : start + (max - start) * (i / samples)));
      const mark = at === undefined ? undefined : before && at < start ? before.level : point(at);
      // A pole, a very narrow peak or an aliased wave can look smooth on
      // an evenly spaced grid. Check off-grid samples against the line the
      // reader would see. Refuse detail too fine for this representation.
      const range = Math.max(...values) - Math.min(...values);
      if (!validNumber(range)) invalid();
      const gap = (max - start) / samples;
      if (at !== undefined && at >= start && mark !== undefined) {
        const index = (at - start) / gap;
        const left = Math.min(samples - 1, Math.floor(index));
        const interpolated = values[left] + (index - left) * (values[left + 1] - values[left]);
        if (Math.abs(mark - interpolated) > range * 0.025) invalid();
      }
      for (let i = 0; i < samples; i++) {
        const step = values[i + 1] - values[i];
        if (Math.abs(step) > range / 2) invalid();
        const t = i % 2 ? 0.381966 : 0.618034;
        const error = point(start + (i + t) * gap) - (values[i] + t * step);
        if (Math.abs(error) > range * 0.025) invalid();
      }
      return { name, expression, samples: values, mark };
    });
    const { bottom, top } = plotRange(lines, before);
    if (!validSpan(bottom, top)) return null;
    return { xLabel, yLabel, min, max, at, ...(before && { before }), lines };
  } catch {
    return null;
  }
}
