// The geometry of a Plot, free of React so it can be tested on its own:
// plot units in, pixel shapes out.

export type PlotItem =
  | { kind: "line"; a: number; b: number; c: number; label: string; color?: string; shade?: "positive" | "negative"; dashed: boolean }
  | { kind: "segment"; x1: number; y1: number; x2: number; y2: number; label: string; color?: string; dashed: boolean }
  | { kind: "vector"; x: number; y: number; fromX: number; fromY: number; label: string; color?: string }
  | { kind: "point"; x: number; y: number; label: string; color?: string; hollow: boolean };

export type PlotShape =
  | { kind: "area"; points: string; color?: string; fallback: string }
  | { kind: "stroke"; x1: number; y1: number; x2: number; y2: number; dashed: boolean; color?: string; fallback: string }
  | { kind: "head"; points: string; color?: string; fallback: string }
  | { kind: "dot"; cx: number; cy: number; hollow: boolean; color?: string; fallback: string };

export interface PlotLabel { text: string; x: number; y: number; anchor: "start" | "middle" | "end"; color?: string; fallback: string }

export interface PlotGeometry {
  width: number;
  height: number;
  frame: { x: number; y: number; width: number; height: number };
  range: { xMin: number; xMax: number; yMin: number; yMax: number };
  grid: Array<{ x1: number; y1: number; x2: number; y2: number; axis: boolean }>;
  ticks: Array<{ x: number; y: number; text: string; anchor: "middle" | "end" }>;
  xLabelY: number;
  yLabelX: number;
  shapes: PlotShape[];
  labels: PlotLabel[];
}

const WIDTH = 360;
const PAD = { left: 30, right: 14, top: 20, bottom: 30 };
const MAX_INNER_HEIGHT = 380;
const PALETTE = ["chart1", "chart2", "chart3", "chart4", "chart5", "chart6"];

function span(min: unknown, max: unknown): [number, number] {
  const low = typeof min === "number" && Number.isFinite(min) ? min : -5;
  const high = typeof max === "number" && Number.isFinite(max) ? max : 5;
  if (high - low > 1e-9 && high - low < 1e7) return [low, high];
  return [-5, 5];
}

/** A step of 1, 2 or 5 times a power of ten that gives at most about ten ticks. */
export function tickStep(range: number): number {
  const rough = range / 10;
  const power = 10 ** Math.floor(Math.log10(rough));
  const unit = rough / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
}

const tidy = (value: number) => String(Number(value.toFixed(6))).replace("-", "−");

/**
 * The part of a·x + b·y + c = 0 inside the box, as its two end points, or null
 * when the line misses the box or is not a line (a = b = 0).
 */
export function lineInBox(a: number, b: number, c: number, box: { xMin: number; xMax: number; yMin: number; yMax: number }): [[number, number], [number, number]] | null {
  if (Math.abs(a) < 1e-12 && Math.abs(b) < 1e-12) return null;
  const hits: Array<[number, number]> = [];
  const add = (x: number, y: number) => {
    const slack = 1e-9;
    if (x < box.xMin - slack || x > box.xMax + slack || y < box.yMin - slack || y > box.yMax + slack) return;
    if (!hits.some(([px, py]) => Math.abs(px - x) < 1e-9 && Math.abs(py - y) < 1e-9)) hits.push([x, y]);
  };
  if (Math.abs(b) > 1e-12) {
    add(box.xMin, (-c - a * box.xMin) / b);
    add(box.xMax, (-c - a * box.xMax) / b);
  }
  if (Math.abs(a) > 1e-12) {
    add((-c - b * box.yMin) / a, box.yMin);
    add((-c - b * box.yMax) / a, box.yMax);
  }
  return hits.length >= 2 ? [hits[0], hits[1]] : null;
}

/** The corners of the box on the side where sign·(a·x + b·y + c) ≥ 0. */
export function halfPlaneInBox(a: number, b: number, c: number, sign: 1 | -1, box: { xMin: number; xMax: number; yMin: number; yMax: number }): Array<[number, number]> {
  const corners: Array<[number, number]> = [[box.xMin, box.yMin], [box.xMax, box.yMin], [box.xMax, box.yMax], [box.xMin, box.yMax]];
  const value = ([x, y]: [number, number]) => sign * (a * x + b * y + c);
  const out: Array<[number, number]> = [];
  corners.forEach((current, index) => {
    const next = corners[(index + 1) % corners.length];
    const here = value(current);
    const there = value(next);
    if (here >= 0) out.push(current);
    if ((here > 0 && there < 0) || (here < 0 && there > 0)) {
      const t = here / (here - there);
      out.push([current[0] + t * (next[0] - current[0]), current[1] + t * (next[1] - current[1])]);
    }
  });
  return out;
}

export function geometry(items: PlotItem[], bounds: { xMin?: unknown; xMax?: unknown; yMin?: unknown; yMax?: unknown }): PlotGeometry {
  const [xMin, xMax] = span(bounds.xMin, bounds.xMax);
  const [yMin, yMax] = span(bounds.yMin, bounds.yMax);
  const box = { xMin, xMax, yMin, yMax };
  // One unit is the same length on both axes, so a right angle looks like one
  // (a weight vector really is drawn perpendicular to its boundary).
  let innerWidth = WIDTH - PAD.left - PAD.right;
  let scale = innerWidth / (xMax - xMin);
  if ((yMax - yMin) * scale > MAX_INNER_HEIGHT) {
    scale = MAX_INNER_HEIGHT / (yMax - yMin);
    innerWidth = (xMax - xMin) * scale;
  }
  const innerHeight = (yMax - yMin) * scale;
  const frame = { x: PAD.left + (WIDTH - PAD.left - PAD.right - innerWidth) / 2, y: PAD.top, width: innerWidth, height: innerHeight };
  const px = (x: number) => frame.x + (x - xMin) * scale;
  const py = (y: number) => frame.y + (yMax - y) * scale;
  const height = PAD.top + innerHeight + PAD.bottom;

  const grid: PlotGeometry["grid"] = [];
  const ticks: PlotGeometry["ticks"] = [];
  const xStep = tickStep(xMax - xMin);
  const yStep = tickStep(yMax - yMin);
  const axisY = yMin <= 0 && yMax >= 0 ? py(0) : frame.y + frame.height;
  const axisX = xMin <= 0 && xMax >= 0 ? px(0) : frame.x;
  for (let x = Math.ceil(xMin / xStep - 1e-9) * xStep; x <= xMax + 1e-9; x += xStep) {
    const zero = Math.abs(x) < xStep / 1e6;
    grid.push({ x1: px(x), y1: frame.y, x2: px(x), y2: frame.y + frame.height, axis: zero });
    if (!zero || !(yMin <= 0 && yMax >= 0)) ticks.push({ x: px(x), y: Math.min(axisY + 12, frame.y + frame.height + 12), text: tidy(zero ? 0 : x), anchor: "middle" });
  }
  for (let y = Math.ceil(yMin / yStep - 1e-9) * yStep; y <= yMax + 1e-9; y += yStep) {
    const zero = Math.abs(y) < yStep / 1e6;
    grid.push({ x1: frame.x, y1: py(y), x2: frame.x + frame.width, y2: py(y), axis: zero });
    if (!zero || !(xMin <= 0 && xMax >= 0)) ticks.push({ x: Math.max(axisX - 5, frame.x - 5), y: py(y) + 3, text: tidy(zero ? 0 : y), anchor: "end" });
  }

  const shapes: PlotShape[] = [];
  const labels: PlotLabel[] = [];
  const insideX = (x: number) => Math.min(frame.x + frame.width - 4, Math.max(frame.x + 4, x));
  const insideY = (y: number) => Math.min(frame.y + frame.height - 5, Math.max(frame.y + 11, y));
  // A label keeps the side it was given unless that would push it out of the
  // frame; its width is estimated, which is enough to keep it inside.
  const label = (text: string, x: number, y: number, color: string | undefined, fallback: string, side: "start" | "middle" | "end" = "start") => {
    if (!text) return;
    const wide = text.length * 6.2;
    let anchor = side;
    if (anchor === "start" && x + wide > frame.x + frame.width) anchor = "end";
    if (anchor === "end" && x - wide < frame.x) anchor = "start";
    if (anchor === "middle" && (x - wide / 2 < frame.x || x + wide / 2 > frame.x + frame.width)) anchor = x > frame.x + frame.width / 2 ? "end" : "start";
    labels.push({ text, x: insideX(x), y: insideY(y), anchor, color, fallback });
  };

  items.slice(0, 40).forEach((item, index) => {
    const fallback = PALETTE[index % PALETTE.length];
    if (item.kind === "line") {
      const ends = lineInBox(item.a, item.b, item.c, box);
      if (item.shade && (Math.abs(item.a) > 1e-12 || Math.abs(item.b) > 1e-12)) {
        const side = halfPlaneInBox(item.a, item.b, item.c, item.shade === "positive" ? 1 : -1, box);
        if (side.length >= 3) shapes.push({ kind: "area", points: side.map(([x, y]) => `${px(x).toFixed(1)},${py(y).toFixed(1)}`).join(" "), color: item.color, fallback });
      }
      if (!ends) return;
      const [[x1, y1], [x2, y2]] = ends;
      shapes.push({ kind: "stroke", x1: px(x1), y1: py(y1), x2: px(x2), y2: py(y2), dashed: item.dashed, color: item.color, fallback });
      // Beside the line, on its open side: right of a falling line, left of a
      // rising one, so the text never runs across the stroke.
      const [left, right] = px(x1) <= px(x2) ? [[px(x1), py(y1)], [px(x2), py(y2)]] : [[px(x2), py(y2)], [px(x1), py(y1)]];
      const dx = right[0] - left[0];
      const dy = right[1] - left[1];
      const along = (t: number) => [left[0] + dx * t, left[1] + dy * t];
      if (Math.abs(dy) < 2) { const [x, y] = along(0.7); label(item.label, x, y - 8, item.color, fallback, "middle"); }
      else if (Math.abs(dx) < 2) { const [x, y] = along(0.3); label(item.label, x + 8, y, item.color, fallback, "start"); }
      else {
        // As far along as the text still fits between the line and the frame.
        const room = Math.min(0.62, Math.max(0.08, (frame.x + frame.width - left[0] - item.label.length * 6.2 - 14) / dx));
        if (dy > 0) { const [x, y] = along(room); label(item.label, x + 9, y - 7, item.color, fallback, "start"); }
        else { const [x, y] = along(1 - room); label(item.label, x - 9, y - 7, item.color, fallback, "end"); }
      }
    } else if (item.kind === "segment") {
      shapes.push({ kind: "stroke", x1: px(item.x1), y1: py(item.y1), x2: px(item.x2), y2: py(item.y2), dashed: item.dashed, color: item.color, fallback });
      label(item.label, (px(item.x1) + px(item.x2)) / 2 + 7, (py(item.y1) + py(item.y2)) / 2 - 7, item.color, fallback, "start");
    } else if (item.kind === "vector") {
      const fromX = px(item.fromX);
      const fromY = py(item.fromY);
      const toX = px(item.fromX + item.x);
      const toY = py(item.fromY + item.y);
      const length = Math.hypot(toX - fromX, toY - fromY);
      if (length < 0.5) {
        shapes.push({ kind: "dot", cx: fromX, cy: fromY, hollow: false, color: item.color, fallback });
        label(item.label, fromX + 8, fromY - 8, item.color, fallback);
        return;
      }
      const ux = (toX - fromX) / length;
      const uy = (toY - fromY) / length;
      const head = Math.min(9, length * 0.45);
      const baseX = toX - ux * head;
      const baseY = toY - uy * head;
      shapes.push({ kind: "stroke", x1: fromX, y1: fromY, x2: baseX, y2: baseY, dashed: false, color: item.color, fallback });
      shapes.push({ kind: "head", points: [[toX, toY], [baseX - uy * head * 0.5, baseY + ux * head * 0.5], [baseX + uy * head * 0.5, baseY - ux * head * 0.5]].map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" "), color: item.color, fallback });
      label(item.label, toX + (ux >= 0 ? 7 : -7), toY + (uy > 0.5 ? 15 : -7), item.color, fallback, ux >= 0 ? "start" : "end");
    } else {
      shapes.push({ kind: "dot", cx: px(item.x), cy: py(item.y), hollow: item.hollow, color: item.color, fallback });
      label(item.label, px(item.x) + 8, py(item.y) - 8, item.color, fallback);
    }
  });

  // Axis names sit where a textbook puts them: at the positive end of each axis.
  return { width: WIDTH, height, frame, range: box, grid, ticks, xLabelY: Math.max(frame.y + 12, axisY - 7), yLabelX: Math.min(frame.x + frame.width - 30, axisX + 7), shapes, labels };
}
