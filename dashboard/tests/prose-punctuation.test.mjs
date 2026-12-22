import assert from "node:assert/strict";
import test from "node:test";
import {
  createEmDashFilter,
  stripEmDashes,
} from "../src/lib/prose-punctuation.ts";
import {
  createHermesEventNormalizationState,
  normalizeHermesEvent,
} from "../src/lib/agent-runtime/hermes-events.ts";

const EM = "—";

function streamed(chunks) {
  const filter = createEmDashFilter();
  return chunks.map((chunk) => filter.push(chunk)).join("") + filter.flush();
}

test("an em dash becomes the punctuation the sentence actually needed", () => {
  assert.equal(
    stripEmDashes(`Bread answers ${EM} then stops.`),
    "Bread answers, then stops.",
  );
  assert.equal(stripEmDashes(`tight${EM}coupling`), "tight, coupling");
  // Already punctuated: no doubling.
  assert.equal(stripEmDashes(`Wait, ${EM} then go`), "Wait, then go");
  // Ranges keep their meaning.
  assert.equal(stripEmDashes(`pages 10${EM}12`), "pages 10 to 12");
  // Nothing to join at a line edge.
  assert.equal(stripEmDashes(`${EM} leading aside`), "leading aside");
  assert.equal(stripEmDashes(`trailing ${EM}`), "trailing");
  assert.equal(stripEmDashes(`(${EM}an aside)`), "(an aside)");
});

test("text without an em dash is returned untouched", () => {
  const text = "A plain sentence with a hyphen-joined word and $x - y$ math.";
  assert.equal(stripEmDashes(text), text);
});

test("missing table entries survive punctuation cleanup at every boundary", () => {
  const table = "Hour | Increase | Total\r\n--- | --- | ---\r\n0 | — | 16\r\n1|—|32\r\n— | 4 | —\r\n| 2 | 8 | — |";
  const input = table + "\r\nUse the first value — then subtract.";
  const expected = table + "\r\nUse the first value, then subtract.";
  assert.equal(stripEmDashes(input), expected);
  assert.equal(streamed([...input]), expected);
  for (let i=0; i<=input.length; i++) {
    assert.equal(streamed([input.slice(0,i),input.slice(i)]),expected);
  }
});

test("bold list labels and descriptions stay readable at every stream boundary", () => {
  const input = "1. **Limits** — Use these first.\n2. __Slopes__ — Take the limit.\n3. **Done.** — Stop.";
  const expected = "1. **Limits**. Use these first.\n2. __Slopes__. Take the limit.\n3. **Done.** Stop.";
  assert.equal(stripEmDashes(input), expected);
  assert.equal(streamed(Array.from(input)), expected);
  for (let i = 1; i < input.length; i++) assert.equal(streamed([input.slice(0,i), input.slice(i)]), expected);
});

test("fenced code is content, not prose, and survives intact", () => {
  const text = [
    `Run this ${EM} carefully:`,
    "```bash",
    `echo "a ${EM} b"`,
    "```",
    `then read it ${EM} slowly.`,
  ].join("\n");
  const out = stripEmDashes(text);
  assert.match(out, /Run this, carefully:/);
  assert.match(out, /echo "a — b"/, "code block was rewritten");
  assert.match(out, /then read it, slowly\./);
});

test("literal spans survive every split, including just after an opening backtick", () => {
  for (const literal of [
    "`a—b`",
    "``a`—b``",
    "~~~text\na — b\n~~~",
    "````md\n```\na — b\n```\n````",
    "[source](https://example.org/a—b)",
    "[file](docs/(notes)—v1.md)",
    "https://example.org/a—b",
    "$a—b$",
    "$$a — b$$",
    "\\(a — b\\)",
    "\\[a — b\\]",
  ]) {
    const raw = `See — ${literal} — then continue.`;
    const expected = `See, ${literal}, then continue.`;
    assert.equal(stripEmDashes(raw), expected);
    assert.equal(streamed([...raw]), expected);
    for (let i = 1; i < raw.length; i++) {
      assert.equal(streamed([raw.slice(0, i), raw.slice(i)]), expected, `${literal}, split ${i}`);
    }
  }
});

test("markup streams immediately and a price does not open a formula", () => {
  const filter = createEmDashFilter();
  assert.equal(filter.push("Run — `"), "Run, `");
  assert.equal(filter.push("a—b"), "a—b");
  assert.equal(filter.push("` now."), "` now.");
  assert.equal(filter.flush(), "");
  assert.equal(streamed([..."Costs $10—12 — with tax."]), "Costs $10 to 12, with tax.");
});

test("chunking cannot change the result", () => {
  const text = [
    `Bread answers ${EM} then stops.`,
    "",
    "```py",
    `x = "keep ${EM} this"`,
    "```",
    "",
    `Pages 10${EM}12, and a trailing dash ${EM}`,
  ].join("\n");
  const whole = stripEmDashes(text);

  for (const size of [1, 2, 3, 5, 7, 13, 64]) {
    const chunks = [];
    for (let index = 0; index < text.length; index += size) {
      chunks.push(text.slice(index, index + size));
    }
    assert.equal(streamed(chunks), whole, `chunk size ${size} diverged`);
  }

  // A split landing exactly on the dash and on a fence marker.
  assert.equal(streamed([`Bread answers ${EM}`, " then stops."]), "Bread answers, then stops.");
  assert.equal(streamed(["``", "`js\n", `a ${EM} b\n`, "```"]), `\`\`\`js\na ${EM} b\n\`\`\``);
});

test("the Hermes stream and the completed message agree", () => {
  const state = createHermesEventNormalizationState();
  const session = "live-1";
  const emit = (type, payload) =>
    normalizeHermesEvent({ type, session_id: session, payload }, session, "pub-1", state);

  emit("message.start", {});
  const first = emit("message.delta", { text: `Bread answers ${EM}` });
  // The dash is held until its right-hand side arrives, so nothing leaks.
  assert.equal(first.map((event) => event.payload.text ?? "").join(""), "Bread answers");
  const second = emit("message.delta", { text: " then stops." });
  assert.equal(second[0].payload.text, ", then stops.");

  const completed = emit("message.complete", {
    status: "complete",
    text: `Bread answers ${EM} then stops.`,
    turn_id: "turn-1",
  });
  // No duplicated residual: the completion sanitizes to exactly what streamed.
  const residual = completed
    .filter((event) => event.type === "assistant.delta")
    .map((event) => event.payload.text)
    .join("");
  assert.equal(residual, "");
  assert.equal(state.assistantText, "Bread answers, then stops.");
  assert.ok(completed.some((event) => event.type === "assistant.completed"));
});

test("a completion that was never streamed is still cleaned", () => {
  const state = createHermesEventNormalizationState();
  const session = "live-2";
  const events = normalizeHermesEvent(
    {
      type: "message.complete",
      session_id: session,
      payload: { status: "complete", text: `Recovered ${EM} in full.`, turn_id: "t" },
    },
    session,
    "pub-2",
    state,
  );
  const text = events
    .filter((event) => event.type === "assistant.delta")
    .map((event) => event.payload.text)
    .join("");
  assert.equal(text, "Recovered, in full.");
  assert.doesNotMatch(state.assistantText, /—/);
});
