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
  assert.deepEqual(answers.reviewOutcome("USEFUL: HELPFUL\nOK", BOUNDARY, []), { program: BOUNDARY, usefulness: "HELPFUL" });
  assert.deepEqual(answers.reviewOutcome("USEFUL: ESSENTIAL\n ok. ", BOUNDARY, []), { program: BOUNDARY, usefulness: "ESSENTIAL" });
  assert.deepEqual(answers.reviewOutcome("USEFUL: HELPFUL\nDROP: the two states show the same labelling.", BOUNDARY, []), { dropped: "the two states show the same labelling.", usefulness: "HELPFUL" });
  // A reply without a grade is an unchecked view, and an unchecked view is not shown.
  assert.deepEqual(answers.reviewOutcome("OK", BOUNDARY, []), { dropped: "the review gave no usefulness grade" });
  const corrected = BOUNDARY.replace('"(w₁, w₂)"', '"w"');
  assert.deepEqual(answers.reviewOutcome(`USEFUL: HELPFUL\n${corrected}`, BOUNDARY, []), { program: corrected, usefulness: "HELPFUL" });
  // A correction that breaks a rule leaves nothing to show: the first program was judged wrong.
  const worse = BOUNDARY.replace("root = Col([title, controls, plane])", "root = Col([title, controls, plane, ref])") + '\nref = SearchImage("perceptron diagram")';
  assert.match(answers.reviewOutcome(`USEFUL: HELPFUL\n${worse}`, BOUNDARY, []).dropped, /corrected program was not usable/);
  const disconnected = 'root = Col([Slider($x, 0, 10), Text("A fixed result")])\n$x = 5';
  assert.deepEqual(answers.reviewOutcome(`USEFUL: HELPFUL\n${disconnected}`, BOUNDARY, [], "explore"), {
    dropped: "not useful: no_effect", usefulness: "DECORATIVE",
  });
  assert.ok("dropped" in answers.reviewOutcome("Looks mostly fine to me.", BOUNDARY, []));
});

test("the view prompt teaches Plot and no longer asks for a picture on every page", () => {
  const prompt = answers.viewSystemPrompt();
  assert.match(prompt, /PlotLine\(a: number, b: number, c: number/);
  assert.match(prompt, /No SearchImage at all on such a page/);
  assert.match(prompt, /Omit photos already shown in the answer/);
  assert.match(prompt, /no worthwhile interaction for this brief, return only NONE/);
  assert.match(prompt, /A label that repeats a slider's value is never a result/);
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

test("a physics view can state real formulas: sines, exponentials, whole circles and curves", async () => {
  const { validateOpenUiProgram } = await import(src("generative-ui/openui-program.ts"));
  const math = await import(src("openui/math-functions.ts"));
  const call = (name, args) => math.mathFunctions.find((definition) => definition.name === name).fn(args);
  assert.ok(Math.abs(call("Sin", { x: call("Rad", { x: 30 }) }) - 0.5) < 1e-12);
  assert.ok(Math.abs(call("Cos", { x: Math.PI }) + 1) < 1e-12);
  assert.ok(Math.abs(call("Exp", { x: 1 }) - Math.E) < 1e-12);
  assert.ok(Math.abs(call("Deg", { x: call("Atan2", { y: 1, x: 1 }) }) - 45) < 1e-9);
  // Undefined results are null, not NaN on the page.
  assert.equal(call("Ln", { x: -1 }), null);
  assert.equal(call("Asin", { x: 2 }), null);
  assert.match(math.MATH_PROMPT, /@Sin\(x: number\)/);

  // An electron's orbit, a charging curve and a standing wave, as a view would write them.
  const program = `root = Col([speed, orbit, tau, charging, wave])
$v = 2
$rc = 1
speed = Slider($v, 0.5, 5, 0.1, "Electron speed")
r = 5.69 * $v
orbit = Plot([PlotCircle(0, 0, r, "r = mv / qB", "chart1"), PlotVector(0, 6, "v", "chart2", r, 0)], -40, 40, -40, 40, "x (mm)", "y (mm)", "Electron orbit")
tau = Slider($rc, 0.2, 3, 0.1, "RC")
charging = Plot([PlotCurve(@Each(@Range(0, 61), "i", [i / 12, 5 * (1 - @Exp(-(i / 12) / $rc))]), "v(t)", "chart1"), PlotSegment($rc, 0, $rc, 3.16, "τ", "chart4", true)], 0, 5, 0, 5.5, "t (s)", "v (V)", "Capacitor voltage", true)
wave = Plot([PlotCurve(@Each(@Range(0, 66), "i", [i, @Sin(3.14159265 * i / 65)]), "fundamental", "chart1")], 0, 65, -1.5, 1.5, "x (cm)", "y", "Standing wave", true)`;
  assert.deepEqual(validateOpenUiProgram(program).errors, []);
  assert.deepEqual(answers.viewProblems(program, []), []);
  // A function the language does not have is still an error.
  assert.ok(validateOpenUiProgram(program.replace("@Exp(", "@Sinh(")).errors.length > 0);
});

test("circles are round, curves are lines, and a graph of two quantities is not a strip", () => {
  const circle = plot.geometry([{ kind: "circle", x: 0, y: 0, r: 2, label: "orbit", dashed: false }], { xMin: -5, xMax: 5, yMin: -5, yMax: 5 });
  const ring = circle.shapes.find((shape) => shape.kind === "ring");
  assert.ok(ring && Math.abs(ring.rx - ring.ry) < 1e-9, "one scale for both axes keeps a circle round");
  assert.ok(Math.abs(ring.rx - 2 * circle.frame.width / 10) < 1e-6);
  assert.equal(circle.labels[0].text, "orbit");

  const points = Array.from({ length: 66 }, (_, i) => [i, Math.sin(Math.PI * i / 65)]);
  const flat = plot.geometry([{ kind: "curve", points, label: "wave", dashed: false }], { xMin: 0, xMax: 65, yMin: -1.5, yMax: 1.5 });
  const graph = plot.geometry([{ kind: "curve", points, label: "wave", dashed: false }], { xMin: 0, xMax: 65, yMin: -1.5, yMax: 1.5, stretch: true });
  // 65 cm against a displacement of 3 units: with one scale the frame is a few pixels high.
  assert.ok(flat.frame.height < 20);
  assert.equal(Math.round(graph.frame.height), 210);
  const path = graph.shapes.find((shape) => shape.kind === "path");
  assert.equal(path.points.split(" ").length, 66);
  // A curve of one point, or none, draws nothing rather than throwing.
  assert.equal(plot.geometry([{ kind: "curve", points: [[1, 1]], label: "", dashed: false }], {}).shapes.length, 0);
});

test("labels on a plot do not print over each other or over the axis names", () => {
  // The wire and the probe sit almost on the same spot; their labels must not.
  const g = plot.geometry([
    { kind: "point", x: 0, y: 0, label: "Wire", hollow: false },
    { kind: "point", x: 0.2, y: 0, label: "At r", hollow: true },
    { kind: "point", x: 0.1, y: 0.1, label: "Probe", hollow: true },
  ], { xMin: -12, xMax: 12, yMin: -12, yMax: 12, xLabel: "x (cm)", yLabel: "y (cm)" });
  const boxes = g.labels.map((label) => ({ left: label.anchor === "end" ? label.x - label.text.length * 6.2 : label.x, right: (label.anchor === "end" ? label.x : label.x + label.text.length * 6.2), top: label.y - 10, bottom: label.y + 3 }));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i], b = boxes[j];
      assert.ok(!(a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top), `${g.labels[i].text} and ${g.labels[j].text} overlap`);
    }
  }
  assert.equal(g.labels.length, 3, "every label is still shown");
  // A label asked for where the x axis is named moves off that name.
  const named = plot.geometry([{ kind: "point", x: 4.2, y: 0.3, label: "end", hollow: false }], { xMin: -5, xMax: 5, yMin: -5, yMax: 5, xLabel: "position along the string (cm)" });
  const free = plot.geometry([{ kind: "point", x: 4.2, y: 0.3, label: "end", hollow: false }], { xMin: -5, xMax: 5, yMin: -5, yMax: 5 });
  assert.notEqual(named.labels[0].y, free.labels[0].y);
});

test("labels of a drawn figure that print over each other send it back to be fixed", () => {
  // The engine drawing as it came out in the app: three labels at the same height, a few units apart.
  const crowded = `root = Col([d])
d = Svg([Rect(64, 20, 112, 126, "surface", "ink", 2), SvgText("Intake valve", 93, 3, 10, "ink", "middle"), SvgText("Exhaust valve", 147, 3, 10, "ink", "middle"), SvgText("Spark plug", 120, 3, 10, "ink", "middle"), SvgText("Piston", 120, 107, 10, "ink", "middle")], "0 0 240 200", "Engine")`;
  const problems = answers.overlappingSvgLabels(crowded);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /"Intake valve" and "Spark plug"/);
  assert.match(problems[0], /"Exhaust valve" and "Spark plug"/);
  assert.doesNotMatch(problems[0], /Piston/);
  assert.ok(answers.viewProblems(crowded, []).some((problem) => /print on top of each other/.test(problem)));
  // Staggered, they are fine; so is a label whose position is computed (it moves with a control).
  const staggered = crowded.replace('SvgText("Spark plug", 120, 3,', 'SvgText("Spark plug", 120, 16,').replace('SvgText("Intake valve", 93, 3,', 'SvgText("Intake valve", 60, 3,').replace('SvgText("Exhaust valve", 147, 3,', 'SvgText("Exhaust valve", 185, 3,');
  assert.deepEqual(answers.overlappingSvgLabels(staggered), []);
  assert.deepEqual(answers.overlappingSvgLabels('d = Svg([SvgText("Piston", 120, pistonY + 12, 10), SvgText("Piston rod", 120, pistonY + 12, 10)], "0 0 240 200", "x")'), []);
});

test("axis numbers stay readable when the quantities are tiny or huge", () => {
  assert.equal(plot.tidy(0.000006), "6×10⁻⁶");
  assert.equal(plot.tidy(-0.000004), "−4×10⁻⁶");
  assert.equal(plot.tidy(2000000), "2×10⁶");
  assert.equal(plot.tidy(100000), "10⁵");
  assert.equal(plot.tidy(0.5), "0.5");
  assert.equal(plot.tidy(-20), "−20");
  assert.equal(plot.tidy(0), "0");
  // The electron orbit drawn in raw metres: eight seven-character numbers along one axis ran into each other.
  const g = plot.geometry([{ kind: "circle", x: 0, y: 0, r: 0.0000057, label: "electron path", dashed: false }], { xMin: -0.0000075, xMax: 0.0000075, yMin: -0.0000075, yMax: 0.0000075 });
  const along = g.ticks.filter((tick) => tick.anchor === "middle").sort((a, b) => a.x - b.x);
  assert.ok(along.length >= 2, "the axis is still numbered");
  for (let i = 1; i < along.length; i += 1) {
    const room = along[i].x - along[i - 1].x;
    const need = (along[i].text.length + along[i - 1].text.length) / 2 * 5.4;
    assert.ok(room >= need, `${along[i - 1].text} and ${along[i].text} have room (${room.toFixed(0)} px for ${need.toFixed(0)})`);
  }
  // Ordinary ranges keep every tick.
  const plain = plot.geometry([], { xMin: -5, xMax: 5, yMin: -5, yMax: 5 });
  assert.equal(plain.ticks.filter((tick) => tick.anchor === "middle").length, 10);
});

test("the review is told whether the companion was asked for", () => {
  assert.match(answers.briefFor("", "how does a relay switch a circuit on and off?", "A relay has a coil and contacts.", []), /^THE USER DID NOT ASK FOR A COMPANION/);
  assert.match(answers.briefFor("", "show me how a relay switches", "A relay has a coil and contacts.", []), /^THE USER ASKED TO SEE OR TRY THIS/);
  assert.match(answers.VIEW_REVIEW_PROMPT, /did not ask for a companion, the page cannot be ESSENTIAL/);
  assert.match(answers.VIEW_REVIEW_PROMPT, /A fixed figure of the topic .* is DECORATIVE/);
});

test("the review checks that nothing leaves the plot at either end of a control", () => {
  // Seen in the replay of real turns: at 20 features the far point fell outside a plot fixed at 95 to 130.
  assert.match(answers.VIEW_REVIEW_PROMPT, /each control at its lowest and at its highest value, everything drawn is still inside the plot/);
});

test("every view is written by the main model unless the fallback is asked for", () => {
  for (const value of ["mechanism", "figure", "explore", "data", "practice", "picture"]) {
    assert.equal(answers.builderFor(value, false, "small", "main"), "main", value);
  }
  process.env.BREADBOARD_VIEW_BUILD_MODEL = "fallback";
  try {
    assert.equal(answers.builderFor("explore", false, "small", "main"), "small");
    assert.equal(answers.builderFor("mechanism", false, "small", "main"), "main");
    assert.equal(answers.builderFor("explore", true, "small", "main"), "main");
  } finally {
    delete process.env.BREADBOARD_VIEW_BUILD_MODEL;
  }
});

test("a large shape filled with ink is sent back: it hides the labels inside it", () => {
  // As drawn in the app: the fridge cabinet, filled with "info", which is the ink colour.
  const cabinet = 'cabinet = Rect(6, 21, 112, 91, "info", "chart1", 1, null, 8)';
  assert.equal(answers.darkFilledShapes(cabinet).length, 1);
  assert.match(answers.viewProblems(`root = Col([d])
${cabinet}
d = Svg([cabinet], "0 0 240 188", "x")`, []).join(" "), /solid dark block/);
  // A light fill, an unfilled outline, and a small solid marker are fine.
  for (const fine of ['Rect(6, 21, 112, 91, "surface", "chart1")', 'Rect(6, 21, 112, 91, null, "ink", 2)', 'Rect(10, 10, 12, 12, "ink")']) {
    assert.deepEqual(answers.darkFilledShapes(fine), [], fine);
  }
});
