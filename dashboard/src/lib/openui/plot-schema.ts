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
  Plot: {
    type: "object",
    properties: {
      children: { type: "array", items: { anyOf: ["PlotLine", "PlotSegment", "PlotVector", "PlotPoint"].map((name) => ({ $ref: `#/$defs/${name}` })) } },
      xMin: number, xMax: number, yMin: number, yMax: number, xLabel: string, yLabel: string, label: string,
    },
    required: ["children"],
    additionalProperties: false,
    description: "A coordinate plane in the reader's own units.",
  },
} as const;

export const PLOT_COMPONENTS = Object.keys(PLOT_DEFS);

/** The library schema with the Plot family added. */
export function withPlotSchema(schema: LibraryJSONSchema): LibraryJSONSchema {
  const base = schema as unknown as { properties: Record<string, unknown>; required: string[]; $defs: Record<string, unknown> };
  return {
    ...base,
    properties: { ...base.properties, ...Object.fromEntries(PLOT_COMPONENTS.map((name) => [name, { $ref: `#/$defs/${name}` }])) },
    required: [...base.required, ...PLOT_COMPONENTS],
    $defs: { ...base.$defs, ...PLOT_DEFS },
  } as unknown as LibraryJSONSchema;
}

/** How a view is told about the family, in the generated prompt's own signature style. */
export const PLOT_PROMPT = `### Plot — anything that lives in a plane
Plot(children: (PlotLine | PlotSegment | PlotVector | PlotPoint)[], xMin?: number, xMax?: number, yMin?: number, yMax?: number, xLabel?: string, yLabel?: string, label?: string) — A coordinate plane in the reader's own units (default −5 to 5 on both axes). Axes, grid, ticks, clipping, arrowheads and label placement are drawn for you, and one unit is the same length on both axes. label says what it shows, for screen readers.
PlotLine(a: number, b: number, c: number, label?: string, color?: Color, shade?: "positive" | "negative", dashed?: boolean) — The whole line a·x + b·y + c = 0. shade "positive" tints the side where a·x + b·y + c > 0. The boundary w₁x₁ + w₂x₂ + b = 0 is PlotLine($w1, $w2, $b); the vertical line x = 2 is PlotLine(1, 0, -2).
PlotSegment(x1: number, y1: number, x2: number, y2: number, label?: string, color?: Color, dashed?: boolean) — A segment between two points: a distance, a margin, a projection.
PlotVector(x: number, y: number, label?: string, color?: Color, fromX?: number, fromY?: number) — An arrow from the origin (or fromX, fromY) with components (x, y).
PlotPoint(x: number, y: number, label?: string, color?: Color, hollow?: boolean) — A dot at (x, y).
Arguments are numbers in plot units and may be expressions of $variables; never pixels. Give things that differ different colors (one class chart1, the other chart4) and keep each label to a few characters. Example:
$w1 = 1
$w2 = 2
$b = -2
plane = Plot([PlotLine($w1, $w2, $b, "w₁x₁ + w₂x₂ + b = 0", "chart1", "positive"), PlotVector($w1, $w2, "(w₁, w₂)", "chart2"), PlotPoint(2, 1, "x = (2, 1)", "chart4")], -4, 4, -4, 4, "x₁", "x₂", "A decision boundary and its weight vector")`;
