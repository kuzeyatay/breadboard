// What a companion view may show (2026-11-29). The user got explanations
// padded with searched web figures unrelated to the question, a "schematic"
// boundary that sloped the wrong way and ignored its own inputs, raw LaTeX in
// labels, and a well-formed view whose "adjacent" option drew the diagonal
// case. These are the rules that came out of it: pages about an idea draw one
// picture of their own (on Plot when it lives in a plane) and search for none;
// pages about concrete things keep their photos; a reviewed view is the only
// kind shown.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(pathToFileURL(path.resolve(import.meta.dirname, "../scripts/learn-worker-import-hook.mjs")));
const src = (file) => pathToFileURL(path.resolve(import.meta.dirname, "../src/lib", file)).href;
const answers = await import(src("generative-ui/interactive-answers.ts"));
const program = await import(src("generative-ui/openui-program.ts"));
const plot = await import(src("openui/components/plot-geometry.ts"));

const BOUNDARY = [
  "root = Col([title, controls, plane])",
  "$w1 = 1",
  "$w2 = 1",
  "$b = 0",
  'title = Title("Weights in 3D, boundary in 2D", "md")',
  'controls = Col([Slider($w1, -3, 3, 1, "w₁"), Slider($w2, -3, 3, 1, "w₂"), Slider($b, -5, 5, 1, "b")], 2)',
  'plane = Plot([PlotLine($w1, $w2, $b, "w₁x₁ + w₂x₂ + b = 0", "chart1", "positive"), PlotVector($w1, $w2, "(w₁, w₂)", "chart2")], -5, 5, -5, 5, "x₁", "x₂", "Decision boundary")',
].join("\n");

test("a Plot program is valid openui-lang and breaks no view rule", () => {
  assert.deepEqual(program.validateOpenUiProgram(BOUNDARY).errors, []);
  assert.deepEqual(answers.viewProblems(BOUNDARY, []), []);
});

test("a page that explains an idea carries no searched picture", () => {
  const withFigure = BOUNDARY.replace("root = Col([title, controls, plane])", "root = Col([title, controls, plane, ref])") +
    '\nref = SearchImage("perceptron", 1.5, "lg", "contain")';
  assert.match(answers.viewProblems(withFigure, []).join("\n"), /no searched pictures: remove SearchImage\("perceptron"\)/);
  // The search that produced the stock neuron collage.
  const figure = 'root = Col([a])\na = SearchImage("perceptron decision boundary diagram", 1.5)';
  assert.match(answers.viewProblems(figure, []).join("\n"), /searches for a figure of an idea/);
});

test("a page about concrete things keeps a photo per thing", () => {
  const trip = [
    "root = Col([title, photos])",
    'title = Title("One day in Lisbon", "lg")',
    'photos = Carousel([SearchImage("Belém Tower Lisbon", 1.25), SearchImage("Jerónimos Monastery", 1.25), SearchImage("pastel de nata", 1.25)])',
  ].join("\n");
  assert.deepEqual(answers.viewProblems(trip, []), []);
});

test("an Image shows only a picture the conversation pointed at, and at most one", () => {
  const frame = "https://i.ytimg.com/vi/BbYV8UfMJSA/hqdefault.jpg";
  const page = (urls) => `root = Col([${urls.map((_, i) => `p${i}`).join(", ")}])\n` + urls.map((url, i) => `p${i} = Image("${url}", "a frame", 1.78, "lg", "contain")`).join("\n");
  assert.deepEqual(answers.viewProblems(page([frame]), [frame]), []);
  assert.match(answers.viewProblems(page(["https://example.org/made-up.png"]), [frame]).join("\n"), /not one of the PICTURES urls/);
  assert.match(answers.viewProblems(page([frame, frame]), [frame]).join("\n"), /at most one Image/);
});

test("LaTeX is flagged in text and labels, and allowed in Math", () => {
  const raw = 'root = Col([t])\nt = Title("Scaling \\\\(u\\\\)", "md")';
  assert.match(answers.viewProblems(raw, []).join("\n"), /contains LaTeX/);
  const subscript = 'root = Col([t])\nt = Text("the line w_1 x_1 + b", "sm")';
  assert.match(answers.viewProblems(subscript, []).join("\n"), /contains LaTeX/);
  const math = 'root = Col([t, m])\nt = Title("Scaling u", "md")\nm = Math("w_1 x_1 + w_2 x_2 + b = 0")';
  assert.deepEqual(answers.viewProblems(math, []), []);
});

test("a drawing beside controls has to move with them", () => {
  // The view the user was shown: three inputs and a fixed line.
  const schematic = [
    "root = Col([controls, diagram])",
    "$w1 = 1",
    "$w2 = 1",
    "$b = 0",
    'controls = Col([Input($w1, "w1", "number"), Input($w2, "w2", "number"), Input($b, "b", "number")], 2)',
    'diagram = Svg([Line(20, 120, 220, 120, "muted", 1), Line(40, 200, 200, 40, "chart1", 3), SvgText("u = (" + $w1 + ", " + $w2 + ", " + $b + ")", 120, 232, 12, "ink", "middle")], "0 0 240 250", "A boundary")',
  ].join("\n");
  assert.match(answers.viewProblems(schematic, []).join("\n"), /The drawing ignores the controls/);
  // Moving through a computed statement counts.
  const computed = [
    "root = Col([control, picture])",
    "$scale = 1",
    'control = Slider($scale, 0.5, 2, 0.1, "Scale")',
    "score = -0.3 * $scale",
    'picture = Svg([Line(30, 60, 210, 60, "muted", 2), Circle(110 + score * 30, 60, 5, "chart1")], "0 0 240 110", "Scores on a number line")',
  ].join("\n");
  assert.deepEqual(answers.viewProblems(computed, []), []);
});

test("a review keeps, corrects or drops a view", () => {
  assert.deepEqual(answers.reviewOutcome("OK", BOUNDARY, []), { program: BOUNDARY });
  assert.deepEqual(answers.reviewOutcome(" ok. ", BOUNDARY, []), { program: BOUNDARY });
  assert.deepEqual(answers.reviewOutcome("DROP: the two states show the same labelling.", BOUNDARY, []), { dropped: "the two states show the same labelling." });
  const corrected = BOUNDARY.replace('"(w₁, w₂)"', '"w"');
  assert.deepEqual(answers.reviewOutcome(corrected, BOUNDARY, []), { program: corrected });
  // A correction that breaks a rule leaves nothing to show: the first program was judged wrong.
  const worse = BOUNDARY.replace("root = Col([title, controls, plane])", "root = Col([title, controls, plane, ref])") + '\nref = SearchImage("perceptron diagram")';
  assert.ok("dropped" in answers.reviewOutcome(worse, BOUNDARY, []));
  assert.ok("dropped" in answers.reviewOutcome("Looks mostly fine to me.", BOUNDARY, []));
});

test("the view prompt teaches Plot and no longer asks for a picture on every page", () => {
  const prompt = answers.viewSystemPrompt();
  assert.match(prompt, /PlotLine\(a: number, b: number, c: number/);
  assert.match(prompt, /No SearchImage at all on such a page/);
  assert.match(prompt, /needs these photos/);
  assert.doesNotMatch(prompt, /at least one picture|reference figure with SearchImage/);
  assert.match(answers.VIEW_REVIEW_PROMPT, /worse than no picture/);
});

test("Plot draws the line the mathematics says", () => {
  const box = { xMin: -5, xMax: 5, yMin: -5, yMax: 5 };
  // x + y = 0: from the top left corner to the bottom right one.
  const ends = plot.lineInBox(1, 1, 0, box).sort((p, q) => p[0] - q[0]);
  assert.deepEqual(ends, [[-5, 5], [5, -5]]);
  // w₂ = 0 is a vertical line, not a division by zero.
  assert.deepEqual(plot.lineInBox(1, 0, -2, box).sort((p, q) => p[1] - q[1]), [[2, -5], [2, 5]]);
  assert.equal(plot.lineInBox(0, 0, 1, box), null);
  assert.equal(plot.lineInBox(1, 1, 50, box), null, "a line outside the frame draws nothing");

  const g = plot.geometry([{ kind: "line", a: 1, b: 1, c: 0, label: "boundary", dashed: false }], box);
  const stroke = g.shapes.find((shape) => shape.kind === "stroke");
  const [left, right] = stroke.x1 < stroke.x2 ? [[stroke.x1, stroke.y1], [stroke.x2, stroke.y2]] : [[stroke.x2, stroke.y2], [stroke.x1, stroke.y1]];
  assert.ok(right[1] > left[1], "x₂ = −x₁ falls to the right on screen");
  // One unit is the same length on both axes, so right angles stay right.
  assert.ok(Math.abs(g.frame.width / (box.xMax - box.xMin) - g.frame.height / (box.yMax - box.yMin)) < 1e-9);
  // The label sits inside the frame, beside the line rather than across it.
  const label = g.labels[0];
  assert.ok(label.x >= g.frame.x && label.x <= g.frame.x + g.frame.width);
});

test("Plot shades a half-plane, draws vectors with heads, and survives bad input", () => {
  const box = { xMin: -4, xMax: 4, yMin: -4, yMax: 4 };
  const side = plot.halfPlaneInBox(0, 1, 0, 1, box);
  assert.ok(side.every(([, y]) => y >= 0) && side.length === 4, "y ≥ 0 is the upper half of the frame");
  const g = plot.geometry([
    { kind: "line", a: 0, b: 1, c: 0, label: "", shade: "positive", dashed: false },
    { kind: "vector", x: 2, y: 1, fromX: 0, fromY: 0, label: "w" },
    { kind: "vector", x: 0, y: 0, fromX: 1, fromY: 1, label: "zero" },
    { kind: "point", x: 1, y: -1, label: "x", hollow: false },
  ], box);
  assert.deepEqual(g.shapes.map((shape) => shape.kind), ["area", "stroke", "stroke", "head", "dot", "dot"]);
  // Nonsense bounds fall back to −5…5 instead of dividing by zero.
  const fallback = plot.geometry([], { xMin: 3, xMax: 3, yMin: Number.NaN, yMax: undefined });
  assert.deepEqual(fallback.range, { xMin: -5, xMax: 5, yMin: -5, yMax: 5 });
  assert.ok(Number.isFinite(fallback.height) && fallback.grid.length > 0);
  assert.equal(plot.tickStep(10), 1);
  assert.equal(plot.tickStep(4), 0.5);
});
