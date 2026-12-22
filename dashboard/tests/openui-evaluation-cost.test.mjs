// The lang-core patch (patches/@openuidev+lang-core+1.2.0.patch): a statement is
// computed once per render, and a nested @Each keeps its own loop variable.
// Upstream inlines every statement at each use and evaluates an @Each template
// once per item, so a saved Explore view whose 801-sample curves read each
// other inside loops took 139 s to draw and froze both the Quartz tab and the
// garden workspace that opened the chat.

import test from "node:test";
import assert from "node:assert/strict";
import { createParser, createStore, evaluateRoot } from "@openuidev/lang-core";
import { OPENUI_LIBRARY_SCHEMA, OPENUI_ROOT } from "../src/lib/openui/generated/library-schema.ts";
import { withPlotSchema } from "../src/lib/openui/plot-schema.ts";
import { mathFunctions, withMathSchema } from "../src/lib/openui/math-functions.ts";
import { liftComputedState } from "../src/lib/generative-ui/openui-state-lift.ts";

// The library's pure functions (@Range, @Format...), without its React components;
// the package exports only its main entry.
const { functions: libraryFunctions } = await import(new URL("lib/functions/index.mjs", import.meta.resolve("@openuidev/intelligent-ui-library")).href);

const schema = withMathSchema(withPlotSchema(OPENUI_LIBRARY_SCHEMA));
const parser = createParser(schema, Array.isArray(OPENUI_ROOT) ? OPENUI_ROOT[0] : OPENUI_ROOT);

/** Evaluates a program the way the chat's Renderer does, counting @Exp calls. */
function render(program) {
  let expCalls = 0;
  const implementations = Object.fromEntries([...libraryFunctions, ...mathFunctions].map((definition) => [definition.name, definition.fn]));
  implementations.Exp = ({ x }) => { expCalls += 1; return Math.exp(x); };
  const functions = Object.fromEntries(Object.entries(schema.functions ?? {})
    .flatMap(([name, definition]) => implementations[name] ? [[name, { ...definition, fn: implementations[name] }]] : []));
  const result = parser.parse(liftComputedState(program));
  assert.deepEqual(result.meta.errors, []);
  const store = createStore();
  store.initialize(result.stateDeclarations ?? {}, {});
  const errors = [];
  const root = evaluateRoot(result, { ctx: { getState: (name) => store.get(name), resolveRef: () => null, functions }, library: { components: {} }, errors });
  assert.deepEqual(errors, []);
  const texts = [];
  JSON.stringify(root, (key, value) => { if (key === "text" && typeof value === "string") texts.push(value); return value; });
  return { texts, expCalls };
}

// The saved view's structure, with the sample count as a parameter.
const neuronView = (samples) => `root = Col([status, labels])
$gap = 9.87
$strength = 12
bDelay = 5
times = @Each(@Range(0, ${samples + 1}), "i", i / 10)
excitation = @Each(times, "t", {t: t, rise: 9.52 * (t / 10 * @Exp(1 - t / 10) + (t >= $gap ? (t - $gap) / 10 * @Exp(1 - (t - $gap) / 10) : 0))})
aCrossings = @Filter(excitation, "rise", ">=", 15)
aFires = @Count(aCrossings) > 0
aTime = aFires ? @First(aCrossings).t : null
bInput = @Each(times, "t", {t: t, rise: t < bDelay ? 0 : excitation[@Round((t - bDelay) * 10)].rise})
bVoltage = @Each(bInput, "b", {t: b.t, rise: b.rise - (aFires && b.t >= aTime ? $strength * (b.t - aTime) / 10 * @Exp(1 - (b.t - aTime) / 10) : 0)})
bCrossings = @Filter(bVoltage, "rise", ">=", 15)
bFires = @Count(bCrossings) > 0
bWouldFire = @Max(bInput.rise) >= 15
aLabel = aFires ? "A spikes at " + @Format(aTime, "number", 1) + " ms" : "A stays below threshold"
bLabel = bFires ? "B spikes" : "B peaks at " + @Format(-70 + @Max(bVoltage.rise), "number", 1) + " mV"
labels = Text(aLabel + "; " + bLabel, "sm")
status = Text(aFires ? (bFires ? "Both fire." : (bWouldFire ? "Inhibition keeps B below threshold." : "B stays below threshold.")) : "Neither fires.", "sm")`;

test("a statement read inside a loop is computed once per render", () => {
  const { texts, expCalls } = render(neuronView(300));
  // Each sample needs at most three exponentials (A's two bumps, B's inhibition).
  // Recomputing statements per item cost tens of millions here.
  assert.ok(expCalls <= 3 * 301 * 2, `@Exp ran ${expCalls} times for 301 samples`);
  assert.ok(texts.includes("Inhibition keeps B below threshold."), texts.join(" | "));
});

test("the saved 801-sample view draws the values its formulas give", () => {
  const started = performance.now();
  const { texts } = render(neuronView(800));
  assert.ok(performance.now() - started < 5000, "the view took longer than 5 s to evaluate");
  // Worked independently: the two input bumps 9.87 ms apart first reach the
  // 15 mV rise at 13.0 ms; B, 5 ms behind and inhibited, peaks at -60.7 mV.
  assert.ok(texts.includes("A spikes at 13 ms; B peaks at -60.7 mV"), texts.join(" | "));
});

test("a nested @Each that reuses the loop name keeps its own variable", () => {
  const { texts } = render(`root = Col([out])
xs = @Each(@Range(0, 3), "t", t * 10)
sums = @Each(@Range(0, 3), "t", t + @Sum(xs))
out = Text(@Join(sums, ","))`);
  // xs is [0, 10, 20] wherever it is read; the outer t never leaks into it.
  assert.deepEqual(texts, ["30,31,32"]);
});
