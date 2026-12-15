import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getEncoding } from "js-tiktoken";
import { replyKind, replyDepthPolicy } from "../src/lib/hermes/explanation-turn.ts";
import { chatFixture } from "../scripts/request-size/chat-fixture.mjs";
import { TURN_CONTEXT_MARKER } from "../src/lib/hermes/prompt-budget.ts";

// Different requests about the same subject should elicit different answers.
const cases = {
  imagine: ["If you were human for a week, what would you do?", "Imagine you got one day to be human. What would you do with it?"],
  conversation: ["What kind of live music would you go see?", "Which band would you want to hear?", "Suppose you were in the audience. Which part would you sing?"],
  story: ["Write me a short story about a day in a new town.", "Tell me a story", "Turn that day into a story."],
  balance: [
    "I see two flows through the wall. How can its temperature be steady?",
    "So the pump is the thing thats keeping the resting voltage constant?",
    "Why does the water level stay the same?",
    "Can you explain what that means for the resting voltage?",
    "So the pump is what keeps the voltage steady?",
  ],
  role: ["What does the compressor do?", "What is the role of the regulator?", "Why do we need an index?"],
  direction: ["whats the direction of current here?", "Which way does the force point?", "What direction will it move?"],
  interpret: [
    "The gain is 0.25. whats that value telling me?",
    "What does this symbol signify here?", "So what does it quantify?",
    "What's the use of this curve? What does it tell us?", "What is this formula telling us?",
    "whats the use of a bode plot? what does it tell us",
    "The graph slopes down. What am I meant to picture?",
    "ok so? what do i do with that number?",
  ],
  qualifier: [
    'Why the word "strictly"? What happens at zero?', 'Why did you say usually?',
    "So always? Even for flatbread?", "You said it's true most days. Why the word usually?",
    "why the word usual? this isnt true for every filter?",
  ],
  consequence: [
    "Okay so take out the pump, would it be steady again? What would happen?",
    "If the pump stops, will it be steady again? What changes?",
    "Would it still work without the battery?", "What would happen if there was no drag?",
    "If you switched the compressor off, would the milk immediately get warm?",
    "What if the filter didn't exist?", "What if we removed this line?",
  ],
  concept: [
    'My notes say "filter before reducing the sample rate." Why does the order matter?',
    "Why do the two readings differ?", "How does an index in a database work?",
    "What causes a circuit to oscillate?", "Explain how a pump works.",
    "Why square the error in the first place?", "dont understand negative feedback",
    "[Ask here: a side question about the highlighted excerpt \"Why now?\"]\nHow does it work?",
  ],
  lesson: ["Teach me about sound from first principles.", "Explain induction in depth.", "Give me a full lesson on circuits."],
  classification: [
    "So are there only two kinds of gates then?", "What types are there?", "How many different forms can this take?",
    "I still don't get it. How many types are there and what does each do?", "Give me a mind map of the design patterns.",
    "Can you explain the main categories of instruments?",
  ],
  claims: ["Is this local memory? Does it solve the bottleneck?", "Are the results stable? Can I assume every run gives the same answer?"],
  connection: [
    "Does this relate to the memory thing?", "How does all this fit together?",
    "i dont actually know what a compiler is how does it relate to these files",
    "What's the big picture here?", "Where does the bridge fit into the song?",
    "Can you put it all together with all three letters and our original question?",
  ],
  definition: ["What's a database index?", "What is induction?", "define a frequency", "What does RMS mean?", "What is JSON?"],
  comparison: ["How does voltage differ from current?", "What's the difference between speed and velocity?", "RAM vs. storage", "Explain the difference between A and B."],
  check: ["Is this an index?", "So this makes the reading lower, right?", "Does it increase or decrease?", "So it went up?", "Wait, that means the sign flips?",
    "I cleared the cache. That's proof the cache was slowing the page down, right?",
    "We had 120 visitors and 6 signups yesterday, 80 visitors and 6 today. So signup performance got worse, right?",
  ],
  step: ["How?", "why?", "Where did the 2 go?", "I don't follow that step.", "Please explain the second line.", "We divided by 3. I don’t get that step.",
    "Show how that comes out of the input difference", "Where does that square come from? Derive it."],
  clarify: ["What does this mean?", "What do you mean by frozen?", "What does it mean here?", "What is this?", "wdym?"],
  repair: ["I’m still lost.", "Explain better", "Can you explain it more simply?", "I still don't get it.", "simpler please",
    "But the reading is zero, so I'm confused", "im confused though, isnt 1 khz lower?",
    "No, I meant how does the road turn the bike?"],
  math: ["Prove it", "Show that the sum of two odd integers is even.", "How do I calculate this?", "Derive the equation for current."],
  procedure: ["How do I add an index?", "Show me how to export this file.", "How can I change my password?", "How do I install this step by step?"],
  diagnosis: ["Why did adding an index fail?", "How do I fix this error?", "Why does Excel keep crashing?", "Why did my last print turn out blank? The test page prints fine.", "My test page works. Why did the document come out blank?"],
  choice: ["Should I add an index?", "Which one should I choose?", "What is the best option for this workload?", "I have ten minutes. Should I wait for a bus?"],
  draft: ["Write an email about how this works.", "Draft a short message to our team.", "Can you write a quick note to my team?",
    "How would you tell a friend that without making it sound dramatic?"],
  edit: ["Give this a light edit", "Make this sound less stiff", "Can you tighten this email?", "Proofread this paragraph."],
  lookup: ["What does USB stand for?", "Calculate 15% of 80.", "How much is 4 × 3?", "42 / 2"],
  status: ["What's the hold up?", "any updates?", "How's it going with the import?", "Are we done yet?"],
  default: [
    "How many pages are there?", "How many in total?", "Just the number. How many types are there?",
    "Give me a mind map in JSON", "Translate 'what types are there' into Dutch",
    "How would it work without equations?", "Why does it slow down? Just the intuition.",
    "Give me the difference in words alone.", "Explain the derivative with no symbols.",
    "Write an article. What does the chart tell us?", "What does this tell me? Keep it short.",
    "Translate 'I'm confused' to Dutch.", "What does it signify? Give me a diagram.",
    "What happens if I take out the battery? Keep it brief.", "Write a poem about what would happen without rain.",
    "", "Thanks!", "What's the weather today?", "Which lecture covers this?", "What did we decide?",
    "Write an article about how this works.", "Translate 'I don't understand' into Dutch.",
    "Edit this script", "Edit the spreadsheet", "Write a note about this in my Garden",
    "Write a user story for the login screen.", "Write a short story using my notes.",
    "What does that mean for me?", "Any updates? Show all the steps.", "How's it going?",
    "Can you please rewrite “explain why” in Spanish?", "Why does this happen? Keep it brief.",
    "Why does this happen in a single sentence?", "Why is it slower? 20 words max.",
    "Is this true? Show the steps.", "Is this true? Draw a chart.", "Compare these in a table.",
    "Do not derive it.", "Is it valid? Walk me through it.", "Is this true? Give a numerical example.",
    "What is a capacitor? Find me the matching lecture.", "What’s due tomorrow?", "What's playing?",
    "Calculate 42 / 2. Just the number.", "Where did my file go?", "Simplify this paragraph",
    "Evaluate this restaurant", "Solve this scheduling conflict", "Integrate Maps into this app",
    "[Ask here: a side question about the highlighted excerpt \"Explain why it happened.\"]\nTranslate this.",
  ],
};

test("a count can refer back to the grouping and a repeated repair can ask for the whole argument", () => {
  const classes = ["What types of motors are there?"];
  assert.equal(replyKind("How many in total are there normally?", classes), "classification");
  assert.equal(replyKind("How many?", classes), "classification");
  assert.equal(replyKind("How many days are left?", classes), "default");
  assert.equal(replyKind("How many?", [...classes, "Unrelated.", "I have these books."]), "default");
  const prior = ["I'm still confused about PRIVATE_TERM", "Why divide by the number?"];
  assert.equal(replyDepthPolicy("How?", prior), replyDepthPolicy("How does this fit together?"));
  assert.doesNotMatch(replyDepthPolicy("How?", prior), /PRIVATE_TERM/);
  assert.equal(replyDepthPolicy("How? One sentence.", prior), "");
  assert.equal(replyKind("You haven't even named the functions yet."), "repair");
  assert.equal(replyKind("Please solve for Vout in their notation."), "math");
  assert.equal(replyKind("How do I connect to this printer?"), "procedure");
});

for (const [kind, questions] of Object.entries(cases)) {
  test(`matches ${kind} questions by intent`, () => {
    for (const question of questions) {
      assert.equal(replyKind(question), kind, question);
      assert.equal(Boolean(replyDepthPolicy(question)), kind !== "default", question);
    }
  });
}

test("a short why can ask about a personal choice without asking for a lesson", () => {
  const previous = ["If you got to be human for a day, what would you do?", "Pick one thing you'd eat."];
  assert.equal(replyKind("Why that one?", previous), "conversation");
  assert.equal(replyKind("why a pear?", previous), "conversation");
  assert.equal(replyKind("why that song?", ["Which band would you want to hear?"]), "conversation");
  assert.equal(replyKind("why a pear?"), "concept");
  assert.equal(replyKind("Why does ice float?", previous), "concept");
  assert.equal(replyKind("Why that one?", [...previous, "Compare these pumps."]), "concept");
  assert.equal(replyKind("Why?", ["Explain the previous step."]), "step");
  assert.equal(replyKind("Why that one? Answer in one sentence.", previous), "default");
  assert.equal(replyKind("What would you pick for me?", previous), "default");
  const cue = replyDepthPolicy("Why that one?", previous);
  assert.ok(!cue.includes("human for a day"));
  assert.ok(chatFixture("Stable", "Why that one?", undefined, previous).content.includes(cue));
});

test("answer a confirmation about a balance briefly without restarting the explanation", () => {
  const first = "Why does the water level stay the same?";
  const next = "So the drain keeps the level steady?";
  const brief = replyDepthPolicy(next, [first]);
  assert.ok(brief.length > 0 && brief.length < replyDepthPolicy(first).length);
  assert.doesNotMatch(brief, /drain|water/);
  assert.equal(replyDepthPolicy(first, [first]), replyDepthPolicy(first));
  assert.equal(replyDepthPolicy(next, ["What is a drain?"]), replyDepthPolicy(next));
});

test("send at most one short cue, with no user text or long instruction catalogue", () => {
  const encoder = getEncoding("o200k_base");
  const cues = Object.values(cases).map(([q]) => replyDepthPolicy(q));
  assert.equal(new Set(cues).size, cues.length);
  for (const cue of cues) assert.ok(encoder.encode(cue).length <= 70, cue);
  const core = readFileSync(new URL("../../hermes-config/system/chat-core.md", import.meta.url), "utf8");
  assert.ok(encoder.encode(core.trim()).length <= 572, "shared chat prompt grew past its previous budget");
  assert.equal(replyDepthPolicy("Why does PRIVATE_SELECTION behave this way?"), replyDepthPolicy("Why does X change?"));
  assert.equal(replyDepthPolicy(undefined), "");
});

test("the style probe uses the actual question and keeps the fixture's comparison cue out of unrelated answers", () => {
  const stale = replyDepthPolicy("RAM vs. storage");
  const fixture = ["Shared voice", TURN_CONTEXT_MARKER, "# server_capability_decision\nTools disabled", stale].join("\n\n");
  for (const question of ["What does this mean?", "Write an email.", "Why does ice float?"]) {
    const { system, content } = chatFixture(fixture, question);
    assert.equal(system, "Shared voice");
    assert.ok(content.startsWith(question + "\n\n<turn_context>"));
    assert.ok(content.includes("# server_capability_decision\nTools disabled"));
    assert.ok(!content.includes(stale));
    const expected = replyDepthPolicy(question);
    if (expected) assert.ok(content.endsWith(expected + "\n</turn_context>"));
  }
});
