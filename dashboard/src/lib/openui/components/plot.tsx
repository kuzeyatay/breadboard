"use client";

// A coordinate plane drawn in the reader's own units.
//
// Views used to place every line and label of a math drawing by hand in Svg
// pixel coordinates, and got them wrong where a reader could see it: a
// decision boundary sloping the wrong way, axes that did not sit at zero, a
// line that left its frame. Here a view states the mathematics (the line
// a·x + b·y + c = 0, the vector (2, 1), the point (1, −1)) and the plane does
// the geometry: scaling, clipping, axes, ticks, arrowheads, label placement.
import { defineComponent } from "@openuidev/react-lang";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useId, useMemo, useState, type PointerEvent } from "react";
import { z } from "zod/v4";
import { geometry, tidy, type PlotItem } from "./plot-geometry";

const color = z.string().optional();
const COLORS: Record<string, string> = {
  ink: "currentColor",
  muted: "var(--openui-intelligent-muted, rgb(0 0 0 / 60%))",
  chart1: "var(--openui-intelligent-chart-1, #0285ff)",
  chart2: "var(--openui-intelligent-chart-2, #00a67d)",
  chart3: "var(--openui-intelligent-chart-3, #8b5cf6)",
  chart4: "var(--openui-intelligent-chart-4, #f4a340)",
  chart5: "var(--openui-intelligent-chart-5, #e46d91)",
  chart6: "var(--openui-intelligent-chart-6, #4b9ca6)",
  danger: "var(--openui-intelligent-danger, #c0392b)",
  success: "var(--openui-intelligent-success, #1e7d4f)",
};
const paint = (value: unknown, fallback: string) =>
  (typeof value === "string" && COLORS[value]) || COLORS[fallback];

export const PlotLine = defineComponent({
  name: "PlotLine",
  props: z.object({ a: z.number(), b: z.number(), c: z.number(), label: z.string().optional(), color, shade: z.enum(["positive", "negative"]).optional(), dashed: z.boolean().optional() }),
  description:
    'The whole line a·x + b·y + c = 0 on a Plot, clipped to the frame; shade "positive" tints the side where a·x + b·y + c > 0. A decision boundary w₁x₁ + w₂x₂ + b = 0 is PlotLine($w1, $w2, $b).',
  component: () => null,
});

export const PlotSegment = defineComponent({
  name: "PlotSegment",
  props: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), label: z.string().optional(), color, dashed: z.boolean().optional() }),
  description: "A straight segment between two points of a Plot, in the plot's own units.",
  component: () => null,
});

export const PlotVector = defineComponent({
  name: "PlotVector",
  props: z.object({ x: z.number(), y: z.number(), label: z.string().optional(), color, fromX: z.number().optional(), fromY: z.number().optional() }),
  description: "An arrow on a Plot from the origin (or fromX, fromY) to that point plus (x, y): a weight vector, a direction, a step.",
  component: () => null,
});

export const PlotPoint = defineComponent({
  name: "PlotPoint",
  props: z.object({ x: z.number(), y: z.number(), label: z.string().optional(), color, hollow: z.boolean().optional() }),
  description: "A dot on a Plot at (x, y), with an optional label beside it.",
  component: () => null,
});

export const PlotCircle = defineComponent({
  name: "PlotCircle",
  props: z.object({ x: z.number(), y: z.number(), r: z.number(), label: z.string().optional(), color, dashed: z.boolean().optional() }),
  description: "A circle on a Plot with centre (x, y) and radius r, in the plot's own units: an orbit, a field line around a wire, a wavefront, a range.",
  component: () => null,
});

export const PlotCurve = defineComponent({
  name: "PlotCurve",
  props: z.object({ points: z.array(z.array(z.number())), label: z.string().optional(), color, dashed: z.boolean().optional() }),
  description: "A smooth-looking curve on a Plot through the given [x, y] points, in order: the graph of a function, a trajectory, a wave. Compute the points with @Each over @Range.",
  component: () => null,
});

type Element = { type?: string; typeName?: string; partial?: boolean; props?: Record<string, unknown> } | null;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The plot's children as plain data; anything unfinished or malformed is skipped. */
function itemsOf(children: unknown): PlotItem[] {
  return (Array.isArray(children) ? children.flat() : []).flatMap((child): PlotItem[] => {
    const element = child as Element;
    const props = element?.props;
    if (element?.type !== "element" || !props || element.partial) return [];
    const label = typeof props.label === "string" ? props.label.trim().slice(0, 60) : "";
    const tone = typeof props.color === "string" ? props.color : undefined;
    switch (element.typeName) {
      case "PlotLine":
        return finite(props.a) && finite(props.b) && finite(props.c)
          ? [{ kind: "line", a: props.a, b: props.b, c: props.c, label, color: tone, shade: props.shade === "positive" || props.shade === "negative" ? props.shade : undefined, dashed: props.dashed === true }]
          : [];
      case "PlotSegment":
        return finite(props.x1) && finite(props.y1) && finite(props.x2) && finite(props.y2)
          ? [{ kind: "segment", x1: props.x1, y1: props.y1, x2: props.x2, y2: props.y2, label, color: tone, dashed: props.dashed === true }]
          : [];
      case "PlotVector":
        return finite(props.x) && finite(props.y)
          ? [{ kind: "vector", x: props.x, y: props.y, fromX: finite(props.fromX) ? props.fromX : 0, fromY: finite(props.fromY) ? props.fromY : 0, label, color: tone }]
          : [];
      case "PlotPoint":
        return finite(props.x) && finite(props.y)
          ? [{ kind: "point", x: props.x, y: props.y, label, color: tone, hollow: props.hollow === true }]
          : [];
      case "PlotCircle":
        return finite(props.x) && finite(props.y) && finite(props.r) && props.r !== 0
          ? [{ kind: "circle", x: props.x, y: props.y, r: props.r, label, color: tone, dashed: props.dashed === true }]
          : [];
      case "PlotCurve": {
        const points = (Array.isArray(props.points) ? props.points : []).flatMap((point): Array<[number, number]> =>
          Array.isArray(point) && finite(point[0]) && finite(point[1]) ? [[point[0], point[1]]] : []);
        return points.length >= 2 ? [{ kind: "curve", points, label, color: tone, dashed: props.dashed === true }] : [];
      }
      default:
        return [];
    }
  });
}

interface PlotProps { children?: unknown; xMin?: number; xMax?: number; yMin?: number; yMax?: number; xLabel?: string; yLabel?: string; label?: string; stretch?: boolean }

function PlotFigure({ props }: { props: PlotProps }) {
  const clip = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const g = useMemo(() => geometry(itemsOf(props.children), props), [props]);
  const title = typeof props.label === "string" ? props.label.trim() : "";
  const [index, setIndex] = useState(-1);
  const count = g.samples.length;
  const inspectable = count > 1;
  const selected = inspectable ? g.samples[index] : undefined;
  const inspect = (event: PointerEvent<SVGSVGElement>) => {
    const matrix = event.currentTarget.getScreenCTM();
    if (!matrix) return;
    const { x, y } = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    const { frame } = g;
    if (x < frame.x || x > frame.x + frame.width || y < frame.y || y > frame.y + frame.height) return;
    let best = Infinity, nearest = 0;
    g.samples.forEach((point, i) => {
      const distance = (x - point.px) ** 2 + (y - point.py) ** 2;
      if (distance < best) { best = distance; nearest = i; }
    });
    setIndex(nearest);
  };
  const drawing = (
    <svg
      className="openui-intelligent-svg bb-openui-plot"
      viewBox={`0 0 ${g.width} ${g.height}`}
      style={{ width: "100%", maxWidth: `${Math.round(g.width * 1.6)}px`, height: "auto", display: "block", marginInline: "auto", overflow: "visible" }}
      role="img" aria-label={title || "Coordinate plot"}
      onPointerMove={inspectable ? event => { if (event.pointerType === "mouse") inspect(event); } : undefined}
      onPointerUp={inspectable ? inspect : undefined}
    >
      <defs>
        <clipPath id={clip}><rect x={g.frame.x} y={g.frame.y} width={g.frame.width} height={g.frame.height} /></clipPath>
      </defs>
      <rect x={g.frame.x} y={g.frame.y} width={g.frame.width} height={g.frame.height} fill="none" stroke="currentColor" strokeOpacity={0.14} />
      {g.grid.map((line, index) => (
        <line key={`g${index}`} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} stroke="currentColor" strokeOpacity={line.axis ? 0.55 : 0.08} strokeWidth={line.axis ? 1.2 : 1} />
      ))}
      {g.ticks.map((tick, index) => (
        <text key={`t${index}`} x={tick.x} y={tick.y} fontSize={9} textAnchor={tick.anchor} fill={COLORS.muted}>{tick.text}</text>
      ))}
      {typeof props.xLabel === "string" && props.xLabel.trim() ? (
        <text x={g.frame.x + g.frame.width - 5} y={g.xLabelY} fontSize={11.5} fontStyle="italic" textAnchor="end" fill="currentColor">{props.xLabel.trim().slice(0, 40)}</text>
      ) : null}
      {typeof props.yLabel === "string" && props.yLabel.trim() ? (
        <text x={g.yLabelX} y={g.frame.y + 12} fontSize={11.5} fontStyle="italic" textAnchor="start" fill="currentColor">{props.yLabel.trim().slice(0, 40)}</text>
      ) : null}
      <g clipPath={`url(#${clip})`}>
        {g.shapes.map((shape, index) => {
          const stroke = paint(shape.color, shape.fallback);
          if (shape.kind === "area") return <polygon key={index} points={shape.points} fill={stroke} fillOpacity={0.1} />;
          if (shape.kind === "stroke") {
            return <line key={index} x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} stroke={stroke} strokeWidth={2.4} strokeLinecap="round" strokeDasharray={shape.dashed ? "6 5" : undefined} />;
          }
          if (shape.kind === "head") return <polygon key={index} points={shape.points} fill={stroke} />;
          if (shape.kind === "ring") {
            return <ellipse key={index} cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} fill="none" stroke={stroke} strokeWidth={2.4} strokeDasharray={shape.dashed ? "6 5" : undefined} />;
          }
          if (shape.kind === "path") {
            return <polyline key={index} points={shape.points} fill="none" stroke={stroke} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={shape.dashed ? "6 5" : undefined} />;
          }
          return <circle key={index} cx={shape.cx} cy={shape.cy} r={4.2} fill={shape.hollow ? "var(--openui-intelligent-canvas, #fff)" : stroke} stroke={stroke} strokeWidth={2} />;
        })}
      </g>
      {g.labels.map((label, index) => (
        <text key={`l${index}`} x={label.x} y={label.y} fontSize={11.5} fontWeight={500} textAnchor={label.anchor} fill={paint(label.color, label.fallback)}
          stroke="var(--openui-intelligent-canvas, #fff)" strokeWidth={3} paintOrder="stroke" strokeLinejoin="round">{label.text}</text>
      ))}
      {selected && (
        <g pointerEvents="none" stroke={paint(selected.color, selected.fallback)}>
          <path d={`M${g.frame.x} ${selected.py} H${selected.px} V${g.frame.y + g.frame.height}`} strokeDasharray="3 3" fill="none" />
          <circle cx={selected.px} cy={selected.py} r={5} strokeWidth={2.5} fill="var(--openui-intelligent-canvas, #fff)" />
        </g>
      )}
    </svg>
  );
  if (!inspectable) return drawing;
  const x = (typeof props.xLabel === "string" && props.xLabel.trim()) || "x";
  const y = (typeof props.yLabel === "string" && props.yLabel.trim()) || "y";
  return (
    <div className="bb-plot">
      {drawing}
      <div className="bb-plot-inspector">
        <output>
          {selected ? <>
            {selected.label && <strong>{selected.label}</strong>}
            <span>{x} = {tidy(selected.x)}</span>
            <span>{y} = {tidy(selected.y)}</span>
          </> : "Point or tap to inspect values"}
        </output>
        {selected && <button type="button" aria-label="Clear selection" onClick={() => setIndex(-1)}><X size={15} /></button>}
        <button type="button" aria-label="Previous point" onClick={() => setIndex(selected ? (index + count - 1) % count : count - 1)}><ChevronLeft size={17} /></button>
        <button type="button" aria-label="Next point" onClick={() => setIndex(selected ? (index + 1) % count : 0)}><ChevronRight size={17} /></button>
      </div>
    </div>
  );
}

export const Plot = defineComponent({
  name: "Plot",
  props: z.object({
    children: z.array(z.union([PlotLine.ref, PlotSegment.ref, PlotVector.ref, PlotPoint.ref, PlotCircle.ref, PlotCurve.ref])),
    xMin: z.number().optional(),
    xMax: z.number().optional(),
    yMin: z.number().optional(),
    yMax: z.number().optional(),
    xLabel: z.string().optional(),
    yLabel: z.string().optional(),
    label: z.string().optional(),
    stretch: z.boolean().optional(),
  }),
  description:
    "A coordinate plane in the reader's own units (default −5 to 5 on both axes) with axes, grid and ticks drawn for you. Its children are stated as mathematics, never pixels, and take expressions, so controls move them. Use it for anything that lives in a plane: lines, boundaries, vectors, points, distances.",
  component: ({ props }) => <PlotFigure props={props} />,
});
