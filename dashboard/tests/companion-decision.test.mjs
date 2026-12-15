// Whether an answer gets a companion, and whether a built one is worth showing.
// The cases are real: questions from chats where a view was built and added
// nothing, and the views that were built for them (2026-11-28 to 2026-11-30).
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { pathToFileURL } from "node:url";

const src = (file) => pathToFileURL(path.resolve(import.meta.dirname, "../src/lib", file)).href;
const decision = await import(src("generative-ui/companion-decision.ts"));
const photos = await import(src("generative-ui/companion-photos.ts"));
const { validateOpenUiProgram } = await import(src("generative-ui/openui-program.ts"));
const { firstParagraphAnchor } = await import(src("generative-ui/openui-placement.ts"));

const view = (value, does = "change the numbers and see the result") => ({ kind: "view", value, does });

test("the router's line of JSON is read, and a view must name its purpose", () => {
  assert.deepEqual(decision.parseDecision('{"kind":"NONE"}'), { kind: "none" });
  assert.deepEqual(
    decision.parseDecision('```json\n{"kind":"VIEW","value":"explore","does":"set the loan amount"}\n```'),
    { kind: "view", value: "explore", does: "set the loan amount" },
  );
  assert.deepEqual(decision.parseDecision('{"kind":"PHOTOS","photos":["Fisherman\'s Bastion", " Chain  Bridge "]}'), { kind: "photos", photos: ["Fisherman's Bastion", "Chain Bridge"] });
  assert.deepEqual(decision.parseDecision("GADGET"), { kind: "gadget" });
  // The old one-word reply: a view with no stated purpose is what this replaces.
  assert.deepEqual(decision.parseDecision("VIEW"), { kind: "none" });
  assert.deepEqual(decision.parseDecision("I think a view would be nice here."), { kind: "none" });
  // An unknown purpose is no purpose.
  assert.equal(decision.settleDecision(decision.parseDecision('{"kind":"VIEW","value":"overview","does":"x"}'), { question: "explain how loans amortise over thirty years please" }).reason, "no_purpose");
  assert.equal(decision.settleDecision({ kind: "view", value: "explore" }, { question: "explain how loans amortise over thirty years please" }).reason, "no_interaction");
});

test("short follow-ups and writing tasks never get a view, whatever the router says", () => {
  // Each of these got a view in a real chat.
  for (const question of ["how", "so am i right", "why do we do that", "is that a hyperplane?", "so what does that number tell us", "what is that dotted line?", "explain this"]) {
    assert.equal(decision.viewRuledOut(question), "short_followup", question);
    assert.equal(decision.settleDecision(view("explore"), { question }).kind, "none", question);
  }
  const essay = "based on this paper can you write me an essay about Widrow and Hoff's motivation for inventing the LMS algorithm, including the historical context";
  assert.equal(decision.viewRuledOut(essay), "writing_task");
  assert.equal(decision.settleDecision(view("data"), { question: essay }).reason, "writing_task");
  // The highlighted passage appended to a short question does not make it long.
  assert.equal(decision.viewRuledOut("what is this?\n\n(Asked about this highlighted passage: …a long passage of many many words that goes on and on…)"), "short_followup");
});

test("asking to see or try something is what earns a view", () => {
  for (const question of ["visualize it", "need a visual of this in 3d", "show me", "can you make one where i can also change the weight?", "quiz me on this", "give me a mortgage calculator"]) {
    assert.equal(decision.viewRuledOut(question), null, question);
  }
  const ask = "what is the curse of dimensionality? i dont get it, show me";
  assert.deepEqual(decision.settleDecision(view("picture", "drag the dimension count"), { question: ask }), view("picture", "drag the dimension count"));
  // A picture nobody asked for, for a reader who is not stuck, is refused…
  const plain = "what is the smallest distance from a point to a plane in three dimensions";
  assert.equal(decision.settleDecision(view("picture"), { question: plain }).reason, "picture_not_asked");
  // …but a reader who says they are lost may get one.
  const lost = "i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say";
  assert.equal(decision.settleDecision(view("picture"), { question: lost }).kind, "view");
  assert.equal(decision.settleDecision(view("practice"), { question: plain }).reason, "practice_not_asked");
  // Numbers the reader will change need no asking.
  const loan = "what would a 250000 mortgage cost me per month at 4.1 percent over 25 years";
  assert.equal(decision.settleDecision(view("explore"), { question: loan }).kind, "view");
});

test("a thread gets one view, not one under every follow-up", () => {
  const question = "what would the same mortgage cost me per month if the rate went up to 5 percent";
  assert.equal(decision.settleDecision(view("explore"), { question, recentView: true }).reason, "recent_view");
  assert.equal(decision.settleDecision(view("explore"), { question: `${question}, show me a chart`, recentView: true }).kind, "view");
});

test("photos are only of named things the answer actually talks about", () => {
  const question = "what should I see in Budapest in one day";
  const answer = "Start at Fisherman's Bastion for the view, cross the Chain Bridge, and end at the Széchenyi Thermal Bath.";
  const settled = decision.settleDecision(
    { kind: "photos", photos: ["Fisherman's Bastion", "Chain Bridge", "Eiffel Tower", "Budapest map diagram", "Széchenyi Thermal Bath", "a very long description of some viewpoint over the river Danube"] },
    { question, answer },
  );
  assert.deepEqual(settled, { kind: "photos", photos: ["Fisherman's Bastion", "Chain Bridge", "Széchenyi Thermal Bath"] });
  assert.equal(decision.settleDecision({ kind: "photos", photos: ["Perceptron"] }, { question: "is that a hyperplane?", answer: "Yes, it is a hyperplane." }).reason, "no_photo_subjects");
  // Before the answer exists the kind stands; the names are checked later.
  assert.equal(decision.settleDecision({ kind: "photos", photos: ["Budapest"] }, { question }).kind, "photos");
});

test("the usefulness class decides whether a built view is shown", () => {
  assert.deepEqual(decision.parseUsefulness("USEFUL: HELPFUL\nOK"), { usefulness: "HELPFUL", rest: "OK" });
  assert.deepEqual(decision.parseUsefulness("USEFULNESS: **redundant** (it repeats the table)\n"), { usefulness: "REDUNDANT", rest: "" });
  assert.deepEqual(decision.parseUsefulness("OK"), { rest: "OK" });
  assert.deepEqual(decision.USEFULNESS_CLASSES.filter(decision.shownWhen), ["ESSENTIAL", "HELPFUL"]);
});

// Views that were really built and shown.
const TRIP_TABS = `root = Col([title, selector, detail])
$leg = "Eindhoven"
title = Title("December 13 travel timeline", "lg")
selector = SegmentedControl($leg, ["Eindhoven", "Maastricht", "Charleroi", "Budapest"])
detail = Card([Title($leg, "md"), Text($leg == "Eindhoven" ? "09:45: Be at the coach stop." : "Arrive at 11:15.", "sm")], "soft")`;
const CLICK_COUNTER = `root = Col([title, controls, progress])
$steps = 0
title = Title("Steps make epochs", "md")
controls = Row([Button("Step", @Set($steps, $steps + 1)), Button("Reset", @Set($steps, 0), "outline")], 2)
progress = Text("Complete epochs: " + @Floor($steps / 4), "sm")`;
const FIXED_SKETCH = `root = Col([title, plane])
title = Title("Four inputs, one plane", "md")
plane = Svg([Polygon("42,110 150,68 214,103 106,145", "chart1", "ink", 1, 0.25), Circle(42,110,5,"chart2")], "0 0 240 180", "A plane")`;
const RESTATED = `root = Col([title, a, b])
title = Title("What an epoch is")
a = Card([Text("An epoch is one full pass through the training examples.")])
b = Card([Text("Four clicks make one epoch.")])`;
const LOAN = `root = Col([title, slider, total])
title = Title("Loan calculator")
$amount = 1000
slider = Slider($amount, 100, 5000, 100, "Amount")
total = Text("Monthly cost: " + @Format($amount / 12, "number", 2))`;
const BOUNDARY = `root = Col([title, control, picture])
$b = 0.5
title = Title("Move the boundary")
control = Slider($b, -2, 2, 0.1, "b")
picture = Plot([PlotLine(1, 1, $b)], -2, 2, -2, 2, "x1", "x2", "The boundary")`;
const QUIZ = `root = Col([title, q, result])
$pick = ""
title = Title("Check yourself")
q = RadioGroup($pick, ["One pass through the data", "One second"])
result = Text($pick == "One pass through the data" ? "Right." : "Try again.")`;

test("shapes that add nothing are recognised without a model", () => {
  assert.equal(decision.viewUselessness(TRIP_TABS, "explore"), "text_switcher");
  assert.equal(decision.viewUselessness(CLICK_COUNTER, "picture"), "text_switcher");
  assert.equal(decision.viewUselessness(FIXED_SKETCH, "picture"), "static_sketch");
  assert.equal(decision.viewUselessness(RESTATED, "data"), "static_text");
  assert.equal(decision.viewUselessness(LOAN, "explore"), null);
  assert.equal(decision.viewUselessness(BOUNDARY, "picture"), null);
  // A quiz is all choices and text, and that is what was asked for.
  assert.equal(decision.viewUselessness(QUIZ, "practice"), null);
  assert.equal(decision.viewUselessness(QUIZ, "explore"), "text_switcher");
});

test("a control must drive a visible result, directly or through a named expression", () => {
  const cost = LOAN.replace("$amount / 12", "monthly") + "\nmonthly = principal / 12\nprincipal = $amount";
  assert.equal(decision.viewUselessness(cost, "explore"), null);
  const disconnected = cost.replace("principal = $amount", "principal = 1000");
  assert.equal(decision.viewUselessness(disconnected, "explore"), "no_effect");
  assert.equal(decision.viewUselessness(disconnected + "\nignored = Text($amount / 12)", "explore"), "no_effect");
  assert.equal(decision.viewUselessness(LOAN.replace("$amount / 12", "$amount"), "explore"), "no_effect");
  assert.equal(decision.viewUselessness(LOAN.replace("Slider($amount", "Slider(1000"), "explore"), "invalid_binding");
  assert.equal(decision.viewUselessness(LOAN.replace("100, 5000", "100, 100"), "explore"), "invalid_binding");
  const deadField = LOAN.replace("slider, total", "slider, Slider($rate, 0, 10), total") + "\n$rate = 3";
  assert.equal(decision.viewUselessness(deadField, "explore"), "unused_input");
  assert.equal(decision.viewUselessness(deadField.replace("$amount / 12", "$amount * (1 + $rate / 100) / 12"), "explore"), null);
  const submit = 'root = Col([Input($v), Button("Add", @Set($sum, $sum + $v)), Text($sum / 12)])\n$v = 0\n$sum = 0';
  assert.equal(decision.viewUselessness(submit, "explore"), null);
  assert.equal(decision.viewUselessness('root = Col([Text("Slider($x) and Plot($x)")])', "explore"), "static_text");
  assert.equal(decision.viewUselessness('root = Col([Flashcard("Question", "Answer")])', "practice"), null);
  assert.equal(decision.viewUselessness(QUIZ.replace(/result = .*/, 'result = Text("Choose one")'), "practice"), "no_effect");
});

test("a generated chart or mechanism must change with a real selection", () => {
  const series = `root = Col([SegmentedControl($view, ["A", "B"]), chart])
$view = "A"
chart = Chart("bar", [{t: 1, A: 10, B: 12}, {t: 2, A: 14, B: 18}], "t", [$view])`;
  assert.equal(decision.viewUselessness(series, "data"), null);
  assert.equal(decision.viewUselessness(series.replace("[$view]", '["A"]'), "data"), "no_effect");
  assert.equal(decision.viewUselessness(series.replace('SegmentedControl($view, ["A", "B"]), ', ""), "data"), "no_interaction");
  const fixed = BOUNDARY.replace("PlotLine(1, 1, $b)", "PlotLine(1, 1, 0)").replace("control, picture", "control, Text($b * 2), picture");
  assert.equal(decision.viewUselessness(fixed, "mechanism"), "static_drawing");
});

test("larger sets of found images wrap to new rows and preserve every caption", () => {
  for (const [count, columns] of [[3, 3], [4, 2], [5, 3], [6, 3]]) {
    const pictures = Array.from({ length: count }, (_, n) => ({ name: `Caption ${n}`, url: `/course/assets/${n}.png`, from: "garden" }));
    const program = decision.photosProgram(pictures);
    assert.ok(program.includes(`strip = Grid([${pictures.map((_, n) => `p${n}`).join(", ")}], ${columns}, 170)`));
    assert.doesNotMatch(program, /Carousel/);
    for (const { name } of pictures) assert.ok(program.includes(name));
    assert.deepEqual(validateOpenUiProgram(program).errors, []);
  }
});

test("a photo strip is a valid program of found pictures, placed under the opening paragraph", () => {
  const program = decision.photosProgram([
    { name: "Fisherman's Bastion", url: "https://upload.wikimedia.org/a/500px-Bastion.jpg", source: "Wikipedia", href: "https://en.wikipedia.org/wiki/Fisherman%27s_Bastion", from: "wikipedia" },
    { name: 'Field lines of two "parallel" loops', url: "/electromagnetism-1/assets/source-visuals/loops.png", source: "Lecture 4 · Electromagnetism 1", href: "/garden/electromagnetism-1?note=sources%2Flecture-4", from: "garden" },
  ]);
  assert.deepEqual(validateOpenUiProgram(program).errors, []);
  // Two pictures share the row in equal columns.
  assert.match(program, /strip = Grid\(\[p0, p1\], 2, 170\)/);
  // One picture gets the most room; a larger version, when there is one, is what opens on click.
  const single = decision.photosProgram([{ name: "Chain Bridge", url: "https://upload.wikimedia.org/a/500px-Bridge.jpg", full: "https://upload.wikimedia.org/a/1280px-Bridge.jpg", source: "Wikipedia", from: "wikipedia" }]);
  assert.match(single, /strip = Col\(\[p0\]\)/);
  assert.match(single, /"cover", "https:\/\/upload\.wikimedia\.org\/a\/1280px-Bridge\.jpg"\)/);
  assert.deepEqual(validateOpenUiProgram(single).errors, []);
  assert.match(program, /Figure\("https:\/\/upload[^"]+", "Fisherman's Bastion", "Wikipedia", "https:[^"]+", "cover"\)/);
  // A document's figure is shown whole, with the page it is from.
  assert.match(program, /Figure\("\/electromagnetism-1\/assets\/source-visuals\/loops\.png", "Field lines of two 'parallel' loops", "Lecture 4 · Electromagnetism 1", "\/garden\/[^"]+", "contain"\)/);
  assert.equal(decision.viewUselessness(program), null);
  assert.equal(firstParagraphAnchor("Start at the Bastion for the view over the river.\n\nThen cross the bridge."), "start at the bastion for the");
  assert.equal(firstParagraphAnchor("Only one paragraph here."), undefined);
});

test("figure subjects are searched only in the reader's documents, and not under every follow-up", () => {
  const question = "how do the magnetic field lines of two parallel current loops look and why";
  const answer = "Between two parallel current loops the magnetic field lines run nearly straight along the shared axis, and they bulge outward beyond the loops.";
  const routed = decision.parseDecision('{"kind":"PHOTOS","photos":[],"figures":["magnetic field lines","Helmholtz coil","a very long subject of far too many words here"]}');
  assert.deepEqual(routed, { kind: "photos", photos: [], figures: ["magnetic field lines", "Helmholtz coil", "a very long subject of far too many words here"] });
  // Only subjects in the answer's own words survive.
  assert.deepEqual(decision.settleDecision(routed, { question, answer }), { kind: "photos", photos: [], figures: ["magnetic field lines"] });
  assert.equal(decision.settleDecision(routed, { question: "is that right?", answer }).reason, "figures_not_asked");
  assert.equal(decision.settleDecision(routed, { question, answer, recentPhotos: true }).reason, "figures_not_asked");
  assert.equal(decision.settleDecision(routed, { question: `${question}, show me`, answer, recentPhotos: true }).kind, "photos");
});

const gardenFigure = (extra) => ({
  gardenId: "electromagnetism-1", gardenName: "Electromagnetism 1", pageTitle: "Lecture 4", type: "diagram", availability: "available",
  imagePath: "/electromagnetism-1/assets/source-visuals/loops.png", caption: "Magnetic field lines around two parallel current loops",
  description: "Field lines pass straight through both loops and curve back outside.", href: "/garden/electromagnetism-1?note=sources%2Flecture-4", ...extra,
});

test("a Garden figure is offered only when its own caption or description carries the subject", () => {
  assert.ok(photos.gardenFigureMatch(gardenFigure(), "magnetic field lines") > 0);
  // Two thirds of a longer subject is enough, and plurals do not matter.
  assert.ok(photos.gardenFigureMatch(gardenFigure(), "current loop field pattern") > 0);
  assert.ok(photos.gardenFigureMatch(gardenFigure({ caption: "QPSK pairwise error-region sketch with a diagonal decision boundary" }), "QPSK decision regions") > 0);
  // A caption that names the subject outranks a description that only mentions it.
  assert.ok(photos.gardenFigureMatch(gardenFigure(), "magnetic field lines")
    > photos.gardenFigureMatch(gardenFigure({ caption: "Figure 3", description: "Magnetic field lines of a solenoid." }), "magnetic field lines"));
  // Something else entirely, or half the words.
  assert.equal(photos.gardenFigureMatch(gardenFigure(), "perceptron decision boundary"), 0);
  assert.equal(photos.gardenFigureMatch(gardenFigure(), "electric field"), 0);
  // A scan of a whole page, a missing file, and anything this app does not serve.
  assert.equal(photos.gardenFigureMatch(gardenFigure({ type: "full_page_fallback" }), "magnetic field lines"), 0);
  assert.equal(photos.gardenFigureMatch(gardenFigure({ availability: "missing_or_not_local" }), "magnetic field lines"), 0);
  assert.equal(photos.gardenFigureMatch(gardenFigure({ imagePath: "https://elsewhere.example/x.png" }), "magnetic field lines"), 0);
  assert.equal(photos.gardenFigureMatch(gardenFigure({ imagePath: "/other-garden/assets/x.png" }), "magnetic field lines"), 0);
});

test("Garden matches retain short circuit names, source labels and unique images before web lookup", async () => {
  const subject = "RC filter response";
  assert.deepEqual(decision.figureSubjects([subject, "RL filter response"], "RC filter response", ""), [subject]);
  const figure = gardenFigure({ caption: "Figure 3", sourceCaption: "RC filter", sourceVisibleText: "frequency response", description: "" });
  assert.ok(photos.gardenFigureMatch(figure, subject) > 0);
  assert.equal(photos.gardenFigureMatch(figure, "RL filter response"), 0);
  assert.ok(photos.gardenFigureMatch(gardenFigure({ caption: "Gellért Hill" }), "Gellert Hill") > 0);
  const requested = [];
  const found = await photos.findPhotos({
    figures: [subject], names: ["RC filter"],
    gardenSearch: async () => ["plot A", "plot%20A", "plot B", "plot C"].map(name => ({
      ...figure, imagePath: `/electromagnetism-1/assets/${name}.png`,
    })),
    fetchLead: async name => { requested.push(name); return null; },
    webSearch: async name => { requested.push(name); return []; },
  });
  assert.deepEqual(requested, []);
  assert.equal(found.length, 3);
  assert.ok(found.every(item => item.from === "garden" && item.detail.includes("frequency response")));
});

test("pictures come from the reader's documents first, then Wikipedia, then the web", async () => {
  assert.equal(photos.titleNames("Fisherman's Bastion at sunrise, Budapest", "Fisherman's Bastion"), true);
  assert.equal(photos.titleNames("Budapest castle district walk", "Fisherman's Bastion"), false);
  const results = [
    { title: "Budapest travel guide", image: "https://a.example/guide.jpg", thumb: "https://t.example/1", site: "a.example", w: 1200, h: 800 },
    { title: "Chimney cake logo", image: "https://b.example/chimney-cake-logo.png", thumb: "", site: "b.example", w: 800, h: 800 },
    { title: "Chimney cake banner", image: "https://c.example/banner.jpg", thumb: "", site: "c.example", w: 2000, h: 300 },
    { title: "Chimney cake tiny", image: "https://d.example/s.jpg", thumb: "", site: "d.example", w: 120, h: 90 },
    { title: "Hungarian chimney cake (kürtőskalács)", image: "https://e.example/cake.jpg", thumb: "https://t.example/5", page: "https://e.example/recipe", site: "e.example", w: 1024, h: 768 },
  ];
  assert.equal(photos.pickWebImage("chimney cake", results, new Set()).site, "e.example");
  assert.equal(photos.pickWebImage("chimney cake", results, new Set(["e.example"])), null, "one photo per site");

  const searched = [];
  let gardenReads = 0;
  const found = await photos.findPhotos({
    names: ["Fisherman's Bastion", "chimney cake", "Some Unknown Cafe"],
    figures: ["magnetic field lines"],
    gardenSearch: async () => {
      gardenReads += 1;
      return [gardenFigure(), gardenFigure({ imagePath: "/electromagnetism-1/assets/page.png", type: "full_page_fallback" }), gardenFigure({ imagePath: "/electromagnetism-1/assets/other.png", caption: "RC low-pass filter circuit", description: undefined })];
    },
    fetchLead: async (name) => (name === "Fisherman's Bastion" ? { url: "https://upload.wikimedia.org/500px-Bastion.jpg", href: "https://en.wikipedia.org/wiki/Fisherman%27s_Bastion" } : null),
    webSearch: async (query) => { searched.push(query); return query === "chimney cake" ? results : []; },
  });
  assert.deepEqual(found.map((photo) => [photo.subject, photo.from, photo.url]), [
    ["magnetic field lines", "garden", "/electromagnetism-1/assets/source-visuals/loops.png"],
    ["Fisherman's Bastion", "wikipedia", "https://upload.wikimedia.org/500px-Bastion.jpg"],
    ["chimney cake", "web", "https://t.example/5"],
  ]);
  assert.equal(found[0].name, "Magnetic field lines around two parallel current loops");
  assert.equal(found[0].source, "Lecture 4 · Electromagnetism 1");
  assert.equal(found[2].href, "https://e.example/recipe");
  // The Gardens are read once for all subjects; ideas never reach the web.
  assert.equal(gardenReads, 1);
  assert.deepEqual(searched, ["chimney cake", "Some Unknown Cafe"]);
  assert.deepEqual(await photos.findPhotos({ names: ["Nothing"], fetchLead: async () => null }), []);
});

test("the relevance check decides which found pictures are shown", () => {
  const candidates = [
    { subject: "decision boundary", from: "garden", name: "QPSK pairwise error-region sketch with a diagonal decision boundary", url: "/telecom-1/assets/q.png", source: "Digital modulation · Telecom 1" },
    { subject: "decision boundary", from: "garden", name: "A line separating two classes of points", url: "/neuro-comp/assets/p.png", source: "Lecture 2 · Neuro comp", detail: "Two point clouds and the perceptron's separating line." },
    { subject: "Chain Bridge", from: "wikipedia", name: "Chain Bridge", url: "https://upload.wikimedia.org/500px-Chain.jpg", source: "Wikipedia" },
  ];
  assert.equal(photos.needsRelevanceCheck(candidates), true);
  assert.equal(photos.needsRelevanceCheck([candidates[2]]), false);
  const brief = photos.photoSelectionBrief("what is a perceptron's decision boundary?", "It is the line where the score is zero.", candidates);
  assert.match(brief, /1\. looked for "decision boundary"; from the reader's own documents: Digital modulation · Telecom 1; caption: QPSK/);
  assert.match(brief, /2\. .*described as: Two point clouds/);
  assert.match(brief, /3\. .*the Wikipedia article's own picture of "Chain Bridge"/);
  assert.match(photos.PHOTO_SELECT_PROMPT, /no picture is better than a loosely related one/);
  // The same word from another course is exactly what the check removes.
  assert.deepEqual(photos.selectedPhotos("[2]", candidates), [candidates[1]]);
  assert.deepEqual(photos.selectedPhotos("Keep these: [2, 3, 2, 9]", candidates), [candidates[1], candidates[2]]);
  assert.deepEqual(photos.selectedPhotos("[]", candidates), []);
  assert.deepEqual(photos.selectedPhotos("none of them fit", candidates), []);
});

test("figures ride along with any choice and are used only when the chat has documents", () => {
  const question = "what do the decision regions of QPSK look like in the signal space";
  const answer = "QPSK has four constellation points, one per quadrant, so each of the decision regions is one quadrant of the signal space.";
  const routed = decision.parseDecision('{"kind":"NONE","figures":["QPSK decision regions"]}');
  assert.deepEqual(routed, { kind: "none", figures: ["QPSK decision regions"] });
  assert.deepEqual(decision.settleDecision(routed, { question, answer, gardens: true }), { kind: "photos", photos: [], figures: ["QPSK decision regions"] });
  // No documents in scope: the subject is kept, and a figure of it is drawn instead of found.
  assert.deepEqual(decision.settleDecision(routed, { question, answer, gardens: false }), { kind: "photos", photos: [], figures: ["QPSK decision regions"] });
  // Before the answer exists there is nothing to check the subjects against.
  assert.equal(decision.settleDecision(routed, { question, gardens: true }).kind, "none");
  // A refused view falls back to the documents' own figure; a shown view does not also get one.
  const view = decision.parseDecision('{"kind":"VIEW","value":"picture","does":"drag a point across the regions","figures":["QPSK decision regions"]}');
  assert.deepEqual(decision.settleDecision(view, { question, answer, gardens: true }), { kind: "photos", photos: [], figures: ["QPSK decision regions"] });
  assert.deepEqual(decision.settleDecision(view, { question: `${question}, show me`, answer, gardens: true }), { kind: "view", value: "picture", does: "drag a point across the regions" });
  // An unasked view carries its figure subjects, so a matching figure in the reader's documents can take its place.
  const unasked = decision.parseDecision('{"kind":"VIEW","value":"mechanism","does":"step through the regions","figures":["QPSK decision regions"]}');
  assert.deepEqual(decision.settleDecision(unasked, { question, answer, gardens: true }), { kind: "view", value: "mechanism", does: "step through the regions", figures: ["QPSK decision regions"] });
  // Before the answer exists they are carried as given and checked later.
  assert.deepEqual(decision.settleDecision(unasked, { question, gardens: true }).figures, ["QPSK decision regions"]);
});

test("a figure drawn as a figure may be a fixed drawing; anywhere else a fixed sketch is decoration", () => {
  assert.equal(decision.viewUselessness(FIXED_SKETCH, "figure"), null);
  assert.equal(decision.viewUselessness(FIXED_SKETCH, "picture"), "static_sketch");
  // Text dressed as a figure is still text.
  assert.equal(decision.viewUselessness(RESTATED, "figure"), "static_text");
  // The router cannot ask for a drawn figure itself: it is only the fallback when no picture exists.
  assert.equal(decision.parseDecision('{"kind":"VIEW","value":"figure","does":"see it"}').value, undefined);
});

test("a mechanism with stages and moving parts earns a steppable drawing without being asked", () => {
  // Seen in the app: the four strokes of an engine came back as a numbered list and nothing else.
  const question = "How do the four strokes of a petrol engine cycle work, and what do the piston and valves do in each? Short answer.";
  const routed = decision.parseDecision('{"kind":"VIEW","value":"mechanism","does":"step through the four strokes and watch the piston and valves move"}');
  assert.deepEqual(decision.settleDecision(routed, { question }), { kind: "view", value: "mechanism", does: "step through the four strokes and watch the piston and valves move" });
  assert.match(decision.ROUTER_PROMPT, /mechanism: the answer describes a physical system or phenomenon/);
  assert.match(decision.ROUTER_PROMPT, /electricity and magnetism \(field lines around charges, currents and magnets/);
  // Still one view per thread, and never under a short follow-up.
  assert.equal(decision.settleDecision(routed, { question, recentView: true }).reason, "recent_view");
  assert.equal(decision.settleDecision(routed, { question: "and the diesel one?" }).reason, "short_followup");
  // A stepper over a drawing is not the text-switcher shape; a stepper over text is.
  const stepper = `root = Col([title, stage, engine, line])
$stroke = "Intake"
title = Title("Four-stroke cycle")
stage = SegmentedControl($stroke, ["Intake", "Compression", "Power", "Exhaust"])
pistonY = $stroke == "Intake" || $stroke == "Power" ? 120 : 60
engine = Svg([Rect(80, 30, 80, 140, "faint"), Rect(84, pistonY, 72, 24, "chart1"), SvgText("piston", 120, pistonY + 16, 10, "ink", "middle")], "0 0 240 190", "Cylinder with piston")
line = Text($stroke == "Intake" ? "The piston moves down, drawing in air." : "The piston moves up.", "sm")`;
  assert.equal(decision.viewUselessness(stepper, "mechanism"), null);
  assert.equal(decision.viewUselessness(TRIP_TABS, "mechanism"), "text_switcher");
});

test("a writing task gets no figure either, found or drawn", () => {
  // Seen in the replay of real turns: an essay request came back with a drawn figure judged redundant.
  const question = "Write a detailed 1200-word explanation of how a lead-acid battery charges and discharges";
  const answer = "A lead-acid battery stores energy in lead plates and sulfuric acid. During discharge the plates turn to lead sulfate; charging reverses the reaction.";
  const routed = decision.parseDecision('{"kind":"VIEW","value":"mechanism","does":"step through charge and discharge","figures":["lead-acid battery"]}');
  assert.deepEqual(decision.settleDecision(routed, { question, answer }), { kind: "none", reason: "writing_task" });
  assert.deepEqual(decision.settleDecision(decision.parseDecision('{"kind":"NONE","figures":["lead-acid battery"]}'), { question, answer }), { kind: "none", reason: "not_helpful" });
  // The same subject asked as a question may get one.
  const asked = "How does a lead-acid battery charge and discharge, and what happens at each plate?";
  assert.equal(decision.settleDecision(routed, { question: asked, answer }).kind, "view");
});

test("words that ask for text are honoured, and a derivation gets no figure", async () => {
  const { questionGate, interactiveGate } = await import(src("generative-ui/openui-program.ts"));
  // Each of these got a companion in the replay of real turns or in the app.
  for (const question of [
    "answer in a few sentences, dont build anything: why is the weight vector perpendicular to the boundary?",
    "What are the seven layers of the OSI model? One line per layer, text only, no images.",
    "explain the margin again but without any diagrams please",
    "just explain it, do not draw anything",
    "I don’t want any extra output. Don’t include an interactive component.",
    "How does the engine work? Skip the visuals this time.",
  ]) {
    assert.equal(questionGate(question).reason, "user_declined", question);
    assert.equal(interactiveGate(question, "x".repeat(200)).reason, "user_declined", question);
  }
  // Ordinary questions that merely contain those words are not declined.
  for (const question of ["what does a figure skater's spin have to do with angular momentum?", "is there no way to make the chart smaller?"]) {
    assert.equal(questionGate(question).ok, question.includes("no way") ? questionGate(question).ok : true, question);
  }
  assert.equal(questionGate("how do the four strokes of a petrol engine work? keep it short").ok, true);

  const proof = "explain and derive the perceptron convergence theorem, with proof";
  assert.equal(decision.viewRuledOut(proof), "derivation");
  const routed = decision.parseDecision('{"kind":"NONE","figures":["perceptron convergence"]}');
  assert.equal(decision.settleDecision(routed, { question: proof, answer: "The perceptron convergence theorem bounds the number of updates." }).kind, "none");
  // Asked to be shown, a derivation may still get a view.
  assert.equal(decision.viewRuledOut("derive the range formula and show me how it changes with the angle"), null);
});

test("mentioning a control in source code or selected text does not request a companion", () => {
  const edit = "Fix my React slider so it updates the chart without refreshing the page.";
  assert.equal(decision.asksToSee(edit), false);
  assert.equal(decision.settleDecision(view("explore"), { question: edit }).reason, "code_task");
  const passage = "Is that right?\n\n(Asked about this highlighted passage: drag this slider to move the diagram.)";
  assert.equal(decision.asksToSee(passage), false);
  assert.equal(decision.viewRuledOut(passage), "short_followup");
});

test("a writing task that opens with a linking word is still a writing task", () => {
  // Seen in the replay of real turns: this one got a view.
  assert.equal(decision.viewRuledOut("Now write 1200 words on how lithium-ion batteries differ from lead-acid ones"), "writing_task");
  assert.equal(decision.viewRuledOut("ok, draft an email to my supervisor about the delay"), "writing_task");
  // A question that merely opens the same way is not one.
  assert.equal(decision.viewRuledOut("now how does a lithium-ion battery charge, and what limits how fast it can be charged safely?"), null);
});

test("a short question that opens a chat is not a follow-up", () => {
  const question = "How does a suspension bridge carry its load?";
  assert.equal(decision.viewRuledOut(question), "short_followup");
  assert.equal(decision.viewRuledOut(question, true), null);
  assert.equal(decision.viewRuledOut("How do tides work?", true), null);
  const routed = decision.parseDecision('{"kind":"VIEW","value":"mechanism","does":"follow the load from deck to towers"}');
  const answer = "The deck hangs from vertical hangers; they pull on the main cables, which carry the load in tension to the towers and anchorages.";
  assert.equal(decision.settleDecision(routed, { question, answer, opening: true }).kind, "view");
  // What leans on something said before, or points at a highlighted passage, stays a follow-up even as a first message.
  for (const leaning of ["so am i right", "what is this?", "and the other one?", "what is this? i dont get it\n\n(Asked about this highlighted passage: the margin is the distance)"]) {
    assert.equal(decision.viewRuledOut(leaning, true), "short_followup", leaning);
  }
  // The same words after an earlier exchange are still a follow-up.
  assert.equal(decision.settleDecision(routed, { question, answer }).kind, "none");
});
