// The Plot family (components/plot.tsx) for the program validator and the
// view prompt. The generated library schema and system prompt come from the
// upstream kit and are not edited by hand, so Breadboard's own additions are
// described here. Property order is the positional argument order and must
// match the components' zod objects.
import type { LibraryJSONSchema } from "@openuidev/lang-core";

const number = { type: "number" } as const;
const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;

const PLOT_DEFS = {
  PlotLine: {
    type: "object",
    properties: { a: number, b: number, c: number, label: string, color: string, shade: { type: "string", enum: ["positive", "negative"] }, dashed: boolean },
    required: ["a", "b", "c"],
    additionalProperties: false,
    description: "The whole line a·x + b·y + c = 0 on a Plot, clipped to the frame.",
  },
  PlotSegment: {
    type: "object",
    properties: { x1: number, y1: number, x2: number, y2: number, label: string, color: string, dashed: boolean },
    required: ["x1", "y1", "x2", "y2"],
    additionalProperties: false,
    description: "A straight segment between two points of a Plot.",
  },
  PlotVector: {
    type: "object",
    properties: { x: number, y: number, label: string, color: string, fromX: number, fromY: number },
    required: ["x", "y"],
    additionalProperties: false,
    description: "An arrow on a Plot.",
  },
  PlotPoint: {
    type: "object",
    properties: { x: number, y: number, label: string, color: string, hollow: boolean },
    required: ["x", "y"],
    additionalProperties: false,
    description: "A dot on a Plot.",
  },
  PlotCircle: {
    type: "object",
    properties: { x: number, y: number, r: number, label: string, color: string, dashed: boolean },
    required: ["x", "y", "r"],
    additionalProperties: false,
    description: "A circle on a Plot.",
  },
  PlotCurve: {
    type: "object",
    properties: { points: { type: "array", items: { type: "array", items: number } }, label: string, color: string, dashed: boolean },
    required: ["points"],
    additionalProperties: false,
    description: "A curve on a Plot through [x, y] points.",
  },
  Plot: {
    type: "object",
    properties: {
      children: { type: "array", items: { anyOf: ["PlotLine", "PlotSegment", "PlotVector", "PlotPoint", "PlotCircle", "PlotCurve"].map((name) => ({ $ref: `#/$defs/${name}` })) } },
      xMin: number, xMax: number, yMin: number, yMax: number, xLabel: string, yLabel: string, label: string, stretch: boolean,
    },
    required: ["children"],
    additionalProperties: false,
    description: "A coordinate plane in the reader's own units.",
  },
} as const;

export const PLOT_COMPONENTS = Object.keys(PLOT_DEFS);

// Figure (components/figure.tsx) is placed by the app in photo strips. The
// validator knows it; the view prompt does not offer it to the model.
const APP_DEFS = {
  Figure: {
    type: "object",
    properties: { src: string, caption: string, source: string, href: string, fit: { type: "string", enum: ["cover", "contain"] }, full: string },
    required: ["src", "caption"],
    additionalProperties: false,
    description: "A found picture with its caption and source.",
  },
} as const;
const ADDED_COMPONENTS = [...PLOT_COMPONENTS, ...Object.keys(APP_DEFS)];

/** The library schema with the Plot family added. */
export function withPlotSchema(schema: LibraryJSONSchema): LibraryJSONSchema {
  const base = schema as unknown as { properties: Record<string, unknown>; required: string[]; $defs: Record<string, unknown> };
  return {
    ...base,
    properties: { ...base.properties, ...Object.fromEntries(ADDED_COMPONENTS.map((name) => [name, { $ref: `#/$defs/${name}` }])) },
    required: [...base.required, ...ADDED_COMPONENTS],
    $defs: { ...base.$defs, ...PLOT_DEFS, ...APP_DEFS },
  } as unknown as LibraryJSONSchema;
}

/** How a view is told about the family, in the generated prompt's own signature style. */
export const PLOT_PROMPT = `### Plot — anything that lives in a plane
Plot(children: (PlotLine | PlotSegment | PlotVector | PlotPoint | PlotCircle | PlotCurve)[], xMin?: number, xMax?: number, yMin?: number, yMax?: number, xLabel?: string, yLabel?: string, label?: string, stretch?: boolean) — A coordinate plane in the reader's own units (default −5 to 5 on both axes). Axes, grid, ticks, clipping, arrowheads and label placement are drawn for you, and one unit is the same length on both axes. label says what it shows, for screen readers.
PlotLine(a: number, b: number, c: number, label?: string, color?: Color, shade?: "positive" | "negative", dashed?: boolean) — The whole line a·x + b·y + c = 0. shade "positive" tints the side where a·x + b·y + c > 0. The boundary w₁x₁ + w₂x₂ + b = 0 is PlotLine($w1, $w2, $b); the vertical line x = 2 is PlotLine(1, 0, -2).
PlotSegment(x1: number, y1: number, x2: number, y2: number, label?: string, color?: Color, dashed?: boolean) — A segment between two points: a distance, a margin, a projection.
PlotVector(x: number, y: number, label?: string, color?: Color, fromX?: number, fromY?: number) — An arrow from the origin (or fromX, fromY) with components (x, y).
PlotPoint(x: number, y: number, label?: string, color?: Color, hollow?: boolean) — A dot at (x, y).
PlotCircle(x: number, y: number, r: number, label?: string, color?: Color, dashed?: boolean) — A whole circle with centre (x, y) and radius r: an orbit, a field line around a wire, a wavefront. Never build a circle out of dots or segments.
PlotCurve(points: number[][], label?: string, color?: Color, dashed?: boolean) — A curve through [x, y] points in order: the graph of a function, a trajectory, a wave. Compute about 40 to 80 points: PlotCurve(@Each(@Range(0, 61), "i", [i / 60 * 2, $A * @Sin(2 * 3.14159 * $f * i / 60 * 2)]), "y(t)", "chart1"). Never draw a curve as a row of PlotPoints.
Units — choose the unit of each axis so its numbers are easy to read, roughly between 0.1 and 1000: millimetres or micrometres rather than 0.000006 m, milliseconds rather than 0.002 s, km/s rather than 2000000 m/s. Convert in the computed statements, name the unit in the axis label ("x (µm)") and use the same unit in the sentence under the drawing.
stretch — leave it out when both axes are lengths in the same unit (geometry, rays, orbits, fields), so circles stay round and right angles look right. Set stretch to true when the axes are different quantities (volts against seconds, displacement against position along a string, speed against time): each axis then fills its own length instead of the graph collapsing into a strip.
Arguments are numbers in plot units and may be expressions of $variables; never pixels. Give things that differ different colors (one class chart1, the other chart4) and keep each label to a few characters. Example:
$w1 = 1
$w2 = 2
$b = -2
plane = Plot([PlotLine($w1, $w2, $b, "w₁x₁ + w₂x₂ + b = 0", "chart1", "positive"), PlotVector($w1, $w2, "(w₁, w₂)", "chart2"), PlotPoint(2, 1, "x = (2, 1)", "chart4")], -4, 4, -4, 4, "x₁", "x₂", "A decision boundary and its weight vector")`;
