import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

async function load(file) {
  const result = await build({ entryPoints: [path.resolve(import.meta.dirname, "../src/lib", file)], bundle: true,
    platform: "node", format: "cjs", packages: "external", write: false });
  const module = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  return module.exports;
}

const checks = await load("generative-ui/openui-program.ts");
const { toolPrograms } = await load("openui/gallery/tool-programs.ts");
const { normalizeGenerativeUiResource } = await load("generative-ui/contracts.ts");

const LONG = "Here is how the loan works. ".repeat(12);

test("the gate skips turns no interactive view can help", () => {
  assert.equal(checks.interactiveGate("hi", "Hello! How can I help?").ok, false);
  assert.equal(checks.interactiveGate("plan my budget, no widgets please", LONG).reason, "user_declined");
  const code = "```ts\n" + "const x = 1;\n".repeat(60) + "```\nThat is it.";
  assert.equal(checks.interactiveGate("fix my code", code).reason, "code_answer");
  assert.equal(checks.interactiveGate("how much will my loan cost?", LONG).ok, true);
});

test("every gallery program validates cleanly", () => {
  for (const program of toolPrograms) {
    const result = checks.validateOpenUiProgram(program.code);
    assert.deepEqual(result.errors, [], program.id);
    assert.equal(result.ok, true, program.id);
  }
});

test("validation names the problems the repair round sends back", () => {
  const result = checks.validateOpenUiProgram('root = Col([Foo("x")])\nlost = Text("never used")');
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /Foo/.test(error)), result.errors.join("\n"));
  assert.ok(result.errors.some((error) => /lost/.test(error)), result.errors.join("\n"));
  assert.equal(checks.validateOpenUiProgram("").ok, false);
  assert.equal(checks.validateOpenUiProgram("x".repeat(70_000)).ok, false);
});

test("model output is unwrapped to the program and titled from it", () => {
  const raw = 'Sure! Here you go:\n```openui\nroot = Col([title])\ntitle = Title("Loan \\"calculator\\"")\n```';
  const program = checks.extractProgram(raw);
  assert.match(program, /^root = Col/);
  assert.equal(checks.programTitle(program, "fallback"), 'Loan "calculator"');
  assert.equal(checks.programTitle("root = Col([])", "My question"), "My question");
  assert.deepEqual(checks.extractJson('```json\n{"a":1}\n```'), { a: 1 });
});

test("a generated answer survives the contract normalizer", () => {
  const program = toolPrograms[0].code;
  const resource = normalizeGenerativeUiResource({
    schemaVersion: 1, kind: "openui-answer", renderer: "openui-answer", id: "openui:gen-42",
    title: "Recipe", createdAt: new Date().toISOString(), actions: [], data: { program },
  });
  assert.equal(resource?.id, "openui:gen-42");
  assert.equal(resource?.data.program, program);
  assert.equal(resource?.data.dataTools, undefined);
});

test("a value computed from a control recomputes instead of freezing", () => {
  const program = [
    "root = Col([s, out])",
    "$dimensions = 2",
    's = Slider($dimensions, 2, 100, 1, "Dimensions")',
    "$span = @Pow(0.01, 1 / $dimensions)",
    'out = Text(@Format($span * 100, "number", 1) + "%")',
  ].join("\n");
  const lifted = checks.extractProgram(program);
  assert.match(lifted, /^span = @Pow\(0\.01, 1 \/ \$dimensions\)$/m, "the derived value becomes a plain statement");
  assert.match(lifted, /@Format\(span \* 100/);
  assert.match(lifted, /^\$dimensions = 2$/m, "real state is left alone");
  assert.equal(checks.validateOpenUiProgram(lifted).ok, true);
  // A control bound to a computed default cannot be lifted; the repair round is told.
  const bound = 'root = Col([s])\n$v = 1 + 1\ns = Slider($v, 0, 9, 1, "V")';
  assert.ok(checks.validateOpenUiProgram(checks.extractProgram(bound)).errors.some((error) => error.includes("computed default")));
});

test("a view is placed after the paragraph it names, when that paragraph exists", () => {
  const answer = [
    "The curse of dimensionality here means that as you add more features, data spreads thin.",
    "In **Cornell's lecture notes**, 1,000 points are spread evenly across a space where every feature ranges from 0 to 1.",
    "So in 100 dimensions, the box still holds only about 10 points on average.",
  ].join("\n\n");
  const raw = 'PLACE AFTER: "In Cornell\'s lecture notes, 1,000 points are spread"\nroot = Col([t])\nt = Title("Explore")';
  assert.equal(checks.extractProgram(raw).startsWith("root = Col"), true, "the placement line is not part of the program");
  const anchor = checks.paragraphAnchor(answer, checks.extractPlacement(raw));
  assert.equal(anchor, "in cornell s lecture notes 1");
  assert.equal(checks.paragraphAnchor(answer, "So in 100 dimensions, the box"), undefined, "after the last paragraph is the default anyway");
  assert.equal(checks.paragraphAnchor(answer, "A sentence that is not in the answer"), undefined);
  const resource = normalizeGenerativeUiResource({
    schemaVersion: 1, kind: "openui-answer", renderer: "openui-answer", id: "openui:x", title: "T",
    createdAt: new Date().toISOString(), actions: [], data: { program: "root = Col([])", placeAfter: anchor },
  });
  assert.equal(resource.data.placeAfter, anchor, "the anchor survives normalisation");
});

test("a view can draw the picture its answer describes, moving with its controls", () => {
  const program = checks.extractProgram([
    "root = Col([t, s, pic])",
    "$span = 10",
    't = Title("Box")',
    's = Slider($span, 1, 100, 1, "Width", "%")',
    "side = $span * 2",
    'pic = Svg([Rect(0, 0, 200, 200, null, "gray", 1), Rect(0, 200 - side, side, side, "teal", null, null, 0.4), SvgText(@Format($span, "number", 0) + "%", 100, 100, 14, null, "middle")], "0 0 200 200", "Box inside the space")',
  ].join("\n"));
  assert.deepEqual(checks.validateOpenUiProgram(program).errors, []);
});
