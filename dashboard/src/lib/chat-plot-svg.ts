import type { Element, ElementContent, Properties } from "hast";
import { plotRange, readChatPlot } from "./chat-plot.ts";
import { tickStep, tidy } from "./openui/components/plot-geometry.ts";

function axis(min: number, max: number) {
  const step = tickStep((max - min) * 2);
  const first = Math.ceil(min / step - 1e-9);
  const ticks: number[] = [];
  for (let i = 0; i < 10 && first + i <= max / step + 1e-9; i++) ticks.push((first + i) * step);
  return ticks;
}

// tidy uses three significant figures in scientific notation. For a narrow
// span that can put the same number on two ticks.
function tickFormat(ticks: number[], span: number) {
  if (new Set(ticks.map(tidy)).size === ticks.length &&
    Math.max(...ticks.map(Math.abs)) < 50 * span) return tidy;
  return (value: number) => {
    const n = Number(value.toPrecision(8));
    const text = String(n);
    return (text.length > 14 ? n.toExponential() : text).replace("-", "−");
  };
}

const colors = ["var(--botanical, currentColor)", "currentColor", "var(--botanical-2, currentColor)"];
const dashes = ["none", "7 4", "2 4"];
const element = (tagName: string, properties: Properties, children: ElementContent[] = []): Element =>
  ({ type: "element", tagName, properties, children });
const round = (n: number) => Math.round(n * 100) / 100;

/** Labels become text nodes only. All coordinates, paths and styles are ours. */
export function chatPlotSvg(source: string): Element | null {
  const plot = readChatPlot(source);
  if (!plot) return null;
  const { xLabel, yLabel, min, max, at, lines, before } = plot;
  const { bottom, top } = plotRange(lines, before);
  const xt = axis(min, max), yt = axis(bottom, top);
  if (!xt.length || !yt.length) return null;
  const fx = tickFormat(xt, max - min), fy = tickFormat(yt, top - bottom);
  const width = 380, y0 = 32, y1 = 192;
  const halfTick = Math.max(15, ...xt.map(n => fx(n).length * 4.3));
  const x0 = Math.max(halfTick, 12 + Math.max(...yt.map(n => fy(n).length), 2) * 8.5);
  const x1 = width - halfTick;
  const X = (x: number) => round(x0 + (x1 - x0) * (x - min) / (max - min));
  const Y = (y: number) => round(y1 - (y1 - y0) * (y - bottom) / (top - bottom));
  const children: ElementContent[] = [];
  function text(content: string, x: number, y: number, anchor = "start", size = 14, weight = 400, limit?: number) {
    // Constrain only long labels. A CJK or wide capital can occupy a full em.
    const estimate = Array.from(content).reduce((w, c) => w + (/[^\u0000-\u024f]|[MW@]/.test(c) ? 1 : /[A-Z]/.test(c) ? .78 : .61), 0) * size;
    children.push(element("text", {
      x, y, fill: "currentColor", fontSize: size, textAnchor: anchor, fontWeight: weight,
      ...(limit && estimate > limit ? { textLength: limit, lengthAdjust: "spacingAndGlyphs" } : {}),
    }, [{ type: "text", value: content }]));
  }
  function line(x1: number, y1: number, x2: number, y2: number, opacity: number, dash = "none", stroke = "currentColor", weight = 1) {
    children.push(element("line", { x1, y1, x2, y2, stroke, strokeOpacity: opacity, strokeWidth: weight, strokeDasharray: dash }));
  }
  text(yLabel, 4, 17, "start", 15, 600, width - 12);
  text(xLabel, width / 2, y1 + 41, "middle", 15, 600, width - 12);
  for (const y of yt) {
    if (Y(y) !== y1) line(x0, Y(y), x1, Y(y), y === 0 ? 0.42 : 0.14);
    text(fy(y), x0 - 7, Y(y) + 4, "end");
  }
  const spacing = xt.length > 1 ? X(xt[1]) - X(xt[0]) : width;
  const every = Math.max(1, Math.ceil((halfTick * 2 + 6) / spacing));
  xt.forEach((x, i) => {
    if (X(x) !== x0) line(X(x), y0, X(x), y1, x === 0 ? 0.42 : 0.14);
    if (i % every === 0) text(fx(x), X(x), y1 + 18, "middle");
  });
  line(x0, y0, x0, y1, 0.38);
  line(x0, y1, x1, y1, 0.38);
  if (at !== undefined && at !== min && at !== max) line(X(at), y0, X(at), y1, 0.55, "3 3");
  let height = y1 + 52;
  const summary = [yLabel + " vs " + xLabel, fx(min) + " to " + fx(max)];
  const start = before ? X(before.until) : x0;
  if (before) {
    const y = Y(before.level);
    const open = lines.every(line => Math.abs(Y(line.samples[0]) - y) > 1);
    line(x0, y, Math.max(x0, start - (open ? 4 : 0)), y, 1, "none", colors[0], 2.6);
    if (open) children.push(element("circle", {
      cx: start, cy: y, r: 3.5, stroke: colors[0], strokeWidth: 2, fill: "none",
    }));
    summary.push(fy(before.level) + " before " + fx(before.until));
  }
  lines.forEach(({ name, samples, expression, mark }, i) => {
    const points = samples.map((v, j) => round(start + (x1 - start) * j / (samples.length - 1)) + "," + Y(v)).join(" ");
    const stroke = colors[i];
    children.push(element("polyline", {
      points, stroke, strokeWidth: 2.6, strokeDasharray: dashes[i], fill: "none",
      strokeLinejoin: "round", strokeLinecap: "round",
    }));
    if (before && samples[0] !== before.level && at !== before.until) {
      children.push(element("circle", { cx: start, cy: Y(samples[0]), r: 3.5, fill: stroke }));
    }
    const value = at !== undefined && mark !== undefined ? "(" + fx(at) + ", " + fy(mark) + ")" : "";
    const legend = [name, value].filter(Boolean).join("  ");
    if (legend) {
      line(5, height + 11, 27, height + 11, 1, dashes[i], stroke, 2.6);
      const rows = name && value && legend.length > 36 ? [name, value] : [legend];
      for (const row of rows) {
        text(row, 36, height + 15, "start", 14, 500, width - 43);
        height += 22;
      }
    }
    summary.push([name, expression, value].filter(Boolean).join(" "));
  });
  if (at !== undefined) lines.forEach(({ mark }, i) => {
    if (mark !== undefined) children.push(element("circle", { cx: X(at), cy: Y(mark), r: 4, fill: colors[i] }));
  });
  return element("svg", {
    viewBox: "0 0 " + width + " " + height, role: "img", "aria-label": summary.join(". "),
    "data-chat-plot": "",
  }, children);
}
