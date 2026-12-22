import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getEncoding } from "js-tiktoken";
import { replyKind, replyDepthPolicy } from "../src/lib/hermes/explanation-turn.ts";
import { chatFixture } from "../scripts/request-size/chat-fixture.mjs";
import { TURN_CONTEXT_MARKER } from "../src/lib/hermes/prompt-budget.ts";

test("a request for a mapping or a strict subset gets one scoped answer", () => {
  const previous = ["Group the entries by supplier"];
  assert.equal(replyKind("Which suppliers have only local stock?",previous,true),"inventory");
  assert.notEqual(replyKind("Which units should I use for distance?",previous,true),"inventory");
  assert.notEqual(replyKind("Which of these should I choose?",previous,true),"inventory");
  for (const q of ["Please pair each workshop with a building", "now map the questions to their real applications",
    "group the samples by date", "Match these clips to the right lecture"]) {
    assert.equal(replyKind(q,[],true),"inventory",q);
    assert.match(replyDepthPolicy(q,[],true),/mapping/i,q);
  }
  for (const q of ["Which chapters cover only exports?", "Also which reports are mostly instructions? What do the rest cover?",
    "Which of these files contain a recording?"]) {
    assert.equal(replyKind(q,[],true),"inventory",q);
    assert.match(replyDepthPolicy(q,[],true),/criterion/i,q);
  }
  for (const q of ["How does the system map a signal to a value?", "Map the park", "What are the types of files?", "Which one should I pick?", "Which symbol do we use for time?"]) {
    assert.notEqual(replyKind(q,[],true),"inventory",q);
  }
  assert.equal(replyDepthPolicy("Match each task to a day. CSV only.",[],true),"");
});

test("a change of subject displaces the prior interpretation while preserving explicit constraints", () => {
  const prior = ["Which relay receives an alert?"];
  for (const q of ["no i meant what detects the fault and sends the alert", "I was asking about the first signature", "What I meant was who approved the leave?"]) {
    assert.match(replyDepthPolicy(q, prior, true), /corrected question first/, q);
  }
  for (const q of ["No I meant give me a hint", "I mean write a full essay on this", "No, I mean only return JSON", "What does this reading mean?"]) {
    assert.doesNotMatch(replyDepthPolicy(q, prior, true), /corrected question first/, q);
  }
});

// Different requests about the same subject should elicit different answers.
const cases = {
  essay: ["Write a small essay leading up to this equation.", "A standalone essay on how these parts work.",
    "Turn the following into a textbook essay.\n\n" + "A long reference. ".repeat(120),
    "Take this into an essay with a proof.", "Write an essay of 600 words on train schedules.",
    "Based on the notes form a continuous textbook style section explaining delay."],
  revision: ["Rewrite the initial essay incorporating that step.", "Based on this rewruite the first essay with minimal changes"],
  transcript: ["Turn the transcript into an essay, keep the speaker's words."],
  evidence: ["Which slide actually shows the axes?", "Did the book give this number or did you add it?"],
  feasibility: ["Can I build this without a paid account?", "What if I made the whole thing work without the internet?", "Is it possible to launch it for free?"],
  revisit: ["Can you explain it again?", "I forgot how the rule worked", "Remind me again, why did it double?", "Re-explain that."],
  practice: ["Give me a hint", "Let me try the next step myself. Only a hint please.",
    "Don't solve it. What's the first thing I should check about the units?",
    "What happens if I remove the gate? Do not solve this for me, just a hint."],
  notation: ["What is x_0?", "What does e[1] mean here?", "Where did T come from?", "wht is F_{t-a}"],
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
    "If I remove the drive, will it spin forever?",
    "What if we drop the last term from this sum? Show both versions.",
  ],
  concept: [
    'My notes say "filter before reducing the sample rate." Why does the order matter?',
    "Why do the two readings differ?", "How does an index in a database work?",
    "What causes a circuit to oscillate?", "Explain how a pump works.",
    "Why square the error in the first place?", "dont understand negative feedback",
    "[Ask here: a side question about the highlighted excerpt \"Why now?\"]\nHow does it work?",
  ],
  lesson: ["Teach me about sound from first principles.", "Explain induction in depth.", "Give me a full lesson on circuits.", "Explain this from the ground up."],
  classification: [
    "So are there only two kinds of gates then?", "What types are there?", "How many different forms can this take?",
    "I still don't get it. How many types are there and what does each do?", "Give me a mind map of the design patterns.",
    "Can you explain the main categories of instruments?",
    "I meant the ones starting with B. Describe each kind of joint for a beginner.",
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
    "Give me an essay outline", "Translate this essay.", "Write a personal essay about my life.",
    "Do not write an essay. One sentence please.", "Grade this essay and give feedback.",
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

test("study follow-ups can be elliptical without hijacking actions, constraints or chat", () => {
  const cue = q => replyDepthPolicy(q, [], true);
  assert.match(cue("I still dont see whether these differ"), /deciding step/);
  assert.match(cue("Now the arrow points outwards. What's j?"), /given quantities/);
  assert.match(cue("Use the labels you used last time"), /earlier example/);
  assert.equal(cue("Write a script to reopen the book."), "");
  assert.equal(cue("Explain in two sentences"), "");
  assert.equal(replyDepthPolicy("I still dont see whether these differ"), "");
});

test("brief study questions can test a negative claim or vary one part of a previous setup", () => {
  const prior = ["How did they assign the labels?"];
  for (const q of ["So B isn't a starting state", "then the two labels aren't exclusive?",
    "wait, r doesnt measure the return", "doesn't that make the scales unequal?",
    "so category 2 is the rare one", "Is it true that a score of zero isn't a loss?"]) {
    assert.equal(replyKind(q, prior, true), "check", q);
    assert.match(replyDepthPolicy(q, prior, true), /conclusion|claim/, q);
  }
  for (const q of ["what about a weighted sample?", "And what about the other end",
    "Do you think we need both axes here?", "Would that still hold in winter?"]) {
    assert.equal(replyKind(q, prior, true), "follow", q);
  }
  for (const q of ["Then open the file that isn't locked", "What about in the notes?",
    "So the label is wrong, fix the table", "What about the second one? One word.",
    "I don't want a derivation.", "What about writing an essay?"]) {
    assert.ok(!["check","follow"].includes(replyKind(q, prior, true)), q);
  }
  assert.equal(replyKind("What about dinner?", []), "default");
});

test("a request for the point of a reading is different from a lookup, a full lesson or an edit", () => {
  for (const q of ["What's the gist of this PDF?", "summarise this handout", "Give me the main point of the article",
    "What are the main takeaways from the lecture?", "What’s the big picture of the whole chapter?",
    "what is the jist of the report", "sum up this reading", "whqat is the gist of this book"]) {
    assert.equal(replyKind(q, [], true), "overview", q);
    const policy = replyDepthPolicy(q, [], true);
    assert.match(policy, /source|reading/);
    assert.ok(policy.length < 330);
  }
  assert.equal(replyKind("Recap how probability works", [], true), "revisit");
  assert.equal(replyKind("Recap interpolation", [], true), "revisit");
  assert.equal(replyKind("Where is the main point of the article stated?", [], true) === "overview", false);
  for (const q of ["Rewrite the summary of the book", "What is a summary?", "Where does the paper state its main point?",
    "Summarize every page of the PDF separately", "What is the gist of this file? Just the answer.",
    "Give me the summary statistics from this report", "Open the summary of the lecture"]) {
    assert.notEqual(replyKind(q, [], true), "overview", q);
  }
});

test("a request for a first move differs from describing an earlier move", () => {
  for (const q of ["Please show me only the first step for this equation", "Just the first move please.",
    "Could you give me just the first step? I want to finish it myself."]) {
    assert.equal(replyKind(q), "practice", q);
  }
  for (const q of ["That was just the first step. What should happen next?",
    "The adjustment is only the first move. Explain the process from start to finish.",
    "Is this just the first step or the whole solution?", "Show me the first step and then work through the rest"]) {
    assert.notEqual(replyKind(q), "practice", q);
  }
});

test("a count can refer back to the grouping and a repeated repair can ask for the whole argument", () => {
  const classes = ["What types of motors are there?"];
  assert.equal(replyKind("Wait were there 2 or 4 kinds? Where would mine fit?", classes), "classification");
  assert.equal(replyKind("So are there three or five families?", classes), "classification");
  assert.notEqual(replyKind("Were there 4 machines in use?", classes), "classification");
  assert.notEqual(replyKind("Do not give me a hint, I need the complete solution."), "practice");
  assert.notEqual(replyKind("Don't solve it using long division. Can you do it another way?"), "practice");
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

test("short study turns ask for different kinds of help even on the same document", () => {
  const enc = getEncoding("o200k_base");
  const kinds = {
    inventory: ["Please list every machine by lecture and page", "Keep lecture numbers alongside the PDF numbers"],
    prerequisites: ["What math do I need to follow this handout?", "What should I know before reading this chapter?"],
    classification: ["Describe each machine, assume I know nothing", "I thought there were multiple containers at each station."],
    concept: ["What happens when the gate closes?", "What determines the load?", "What mechanism measures the weight?"],
    conclusion: ["Write a conclusion for this PDF", "No, write an actual conclusion I can add to my report"],
    evidence: ["What about in the lecture transcript?", "Does any of the material in this course explain the bend?"],
    lesson: ["I need a connected explanation covering the three parts."],
    repair: ["You are just confusing me. Explain the original highlight."],
    revisit: ["I don't remember it."],
    check: ["So a running sum is also a state?", "Do any of these affect demand?"],
    notation: ["I saw this as u[n] -> y[n]"],
    connection: ["I saw this in statistics."],
    definition: ["What is first come first served?"],
    clarify: ["What is this then?"],
    math: ["Show me the formula for the terms inside the sum."],
    default: ["I need an outline for the conclusion", "Draw every device in this PDF.",
      "Translate 'what about in the notes?'", "Just the answer. Does any of the material explain this?",
      "Write code to list all course pages", "List every item in a table."],
  };
  for (const [kind, queries] of Object.entries(kinds)) for (const q of queries) {
    assert.equal(replyKind(q, [], true), kind, q);
    const cue = replyDepthPolicy(q, [], true);
    assert.ok(enc.encode(cue).length <= 70, cue);
  }
});

for (const [kind, questions] of Object.entries(cases)) {
  test(`matches ${kind} questions by intent`, () => {
    for (const question of questions) {
      assert.equal(replyKind(question), kind, question);
      assert.equal(Boolean(replyDepthPolicy(question)), kind !== "default", question);
    }
  });
}

test("work from known starting conditions and make tradeoffs conditional on the reader's goal", () => {
  const missing = replyDepthPolicy("If we remove the second line, will the value fall?");
  assert.match(missing, /initial|starting|[Ss]tart from the known state/);
  assert.match(missing, /unknown|missing/);
  assert.match(replyDepthPolicy("Which one should I use?"), /priorit|goal/);
  const core = readFileSync(new URL("../../hermes-config/system/chat-core.md", import.meta.url), "utf8");
  assert.match(core, /If a missing fact or priority changes the answer, show how/);
  for (const q of ["Give me a two bullet outline on which site to choose",
    "I can spare 20 min. Which queue should I join? Answer in one sentence."]) {
    assert.equal(replyKind(q), "default");
    assert.equal(replyDepthPolicy(q), "", "the shared instruction applies even when format controls the turn");
  }
  for (const q of ['Translate "which site should I choose?" into Spanish in one sentence',
    "Which should I pick? Just the answer", "Which queue should I join? Yes or no.",
    "Write one sentence describing which class to choose"]) assert.equal(replyDepthPolicy(q), "", q);
  for (const q of ["What if we drop by a little earlier?", "What if the price drops?",
    "What if we drop a ball in water?"]) assert.notEqual(replyKind(q), "consequence", q);
});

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
  assert.match(brief,/direct effect/);
  assert.notEqual(brief,replyDepthPolicy(next));
  assert.doesNotMatch(brief, /drain|water/);
  assert.equal(replyDepthPolicy(first, [first]), replyDepthPolicy(first));
  assert.equal(replyDepthPolicy(next, ["What is a drain?"]), replyDepthPolicy(next));
});

test("distinguish checking attribution from matching two sources in a compound question", () => {
  const kind = q => replyKind(q,[],true);
  assert.equal(kind("Which value are you using? Does the handout give this number?"),"evidence");
  assert.equal(kind("I missed the step in the notes. How does this give the same rule as the book?"),"connection");
});

test("read names together on the learner's line while keeping questions about words in context", () => {
  const kind = q => replyKind(q,[],true);
  for (const q of [
    "What are θ and θ_ref?", "what is a here?", "why the subscript j?",
    "What is u and what is T?", "what do k₁, k₂ and k₃ represent?",
    "Explain each variable in the expression", "what is R(x)? gain/input?",
    "what does z[3] stand for?", "What is q and qmax here?", "What does this prime mean?",
  ]) assert.equal(kind(q),"notation",q);
  for (const q of [
    "what is a mean in statistics?", "what does RAM stand for?", "what are DIY and FAQ?",
    "what is art and why do people care?", "what does the apple symbolize here?",
    "What is the symbol of hope in the poem?", "what is z? How would you measure that in practice?",
    "write a paragraph about the symbol in the novel", "just a hint for the subscript in the formula",
    "What does the prime minister do here?", "Show all equations with each variable defined",
  ]) assert.notEqual(kind(q),"notation",q);
});

test("follow the quantity the reader picked, the event producing it, or the change in equations", () => {
  const kind = q => replyKind(q,[],true);
  const cue = q => replyDepthPolicy(q,[],true);
  for(const q of ["What is B(t)?", "What does r stand for in this line?", "What is F here?"]) {
    assert.equal(kind(q),"notation",q);
    assert.doesNotMatch(cue(q),/each mark/);
    assert.match(cue(q),/what sets|determines/i);
  }
  assert.equal(kind("what happens that results in H(t) if nobody touches it?"),"concept");
  const removal=cue("What happens if we remove the lever?");
  assert.match(removal,/only what they propose/);
  assert.doesNotMatch(removal,/all inputs off/);
  assert.equal(cue("what happens that results in H(t) if nobody touches it?"),removal);
  assert.equal(cue("what happens that produces Q if we arent manually doing anything?"),removal);
  assert.doesNotMatch(cue("Nobody helped with this proof. Could you give me a hint?"),/intervention/);
  assert.equal(kind("I've seen this rule without a forcing term. Explain how the equation becomes this one."),"connection");
  assert.equal(kind("Please give the actual formula for w(t) with all necessary variables defined."),"math");
  assert.equal(kind("What is the formula for u with all the terms defined?"),"math");
  assert.match(cue("What is the formula for u with all the terms defined?"),/one formula/);
  assert.match(cue("Show both equations with all variables defined"),/each expression/);
  assert.match(cue("Derive the equation with all variables defined"),/each expression/);
  assert.doesNotMatch(cue("Why does nobody believe the narrator?"),/intervention/);
  assert.doesNotMatch(cue("What happens if we don't know the friction coefficient?"),/intervention/);
  assert.equal(kind("What is the formula for u with all terms defined? No explanation."),"default");
  assert.equal(kind("Where did that 30 come from? Can I use it again?"),"evidence");
  assert.equal(kind("Where did T come from?"),"notation");
  // The same evidence can fit several histories even without a measurement.
  for (const q of ["So the count never changes, does this mean nobody came in?",
    "So the invitation never came, does that mean they forgot about us?"]) {
    assert.match(cue(q),/another explanation/);
    assert.match(cue(q),/distinguish/);
  }
  assert.doesNotMatch(cue("Is the course title unchanged?"),/measurements/);
});

test("source references differ from requests to create a table or slides", () => {
  const prior=["Write an essay on feedback."];
  const kind=q=>replyKind(q,prior,true);
  const linked="How does this connect to the speed controller in the slides?";
  assert.equal(kind(linked),"connection");
  assert.match(replyDepthPolicy(linked,prior,true),/actually present in their source/);
  assert.match(replyDepthPolicy("Add the missing details to the essay",prior,true),/Copy unchanged sentences/);
  assert.doesNotMatch(replyDepthPolicy("Rewrite the essay and add some details",prior,true),/Copy unchanged sentences/);
  assert.equal(kind("How does this relate to the other value in the table?"),"connection");
  assert.equal(kind("How does this work? Explain it in a table."),"default");
  assert.equal(kind("Create slides for this."),"default");
  const absent="I don't understand how X is an input of G, it isn't even used inside the equations?";
  assert.equal(kind(absent),"notation");
  assert.match(replyDepthPolicy(absent,prior,true),/substitute back/);
  assert.doesNotMatch(replyDepthPolicy("Can you tell me where this equation came from?",prior,true),/substitute back/);
});

test("the writer respects a change of task even after a request for a long essay", () => {
  const earlier = ["Write an essay of at least 600 words about factory production."];
  for (const q of ["Actually never mind the essay, just give me one short sentence.",
    "Instead of writing the essay, give me a hint", "Please check this essay and give feedback.",
    "Could you give me feedback on the essay?", "How should I write an essay about these parts?"]) {
    assert.ok(!["essay","revision"].includes(replyKind(q,earlier,true)),q);
  }
});

test("the latest task controls the level of detail on a follow-up", () => {
  const prior=["Write an essay about a precision scale."];
  const cue=q=>replyDepthPolicy(q,prior,true);
  assert.match(cue("Forget the essay, give me a sentence on how the weight is found."),/actual values/);
  assert.equal(cue("Forget the essay. What's your name?"),"");
  assert.match(cue("How does it respond? No equations."),/words alone/);
  assert.equal(cue("What's the answer? Just the number, no equations."),"");
  assert.equal(cue("Translate how this works without equations."),"");
  assert.match(cue("Why do we subtract the closing term from the opening term?"),/intermediate values/);
  assert.doesNotMatch(cue("Why do we add a pinch of salt?"),/intermediate values/);
  assert.match(cue("We added 15 and lost 9, how are there 20 left?"),/given quantities/);
});

test("a requested continuation can open like a question", () => {
  for (const q of [
    "Okay now what I want you to do is write an essay on storage. They know arrays, start there.",
    "What I need is a short essay on this topic, with examples.",
    "I would like an essay leading from what we used in another course.",
    "I'd like a standalone essay building up to the formula.",
  ]) assert.equal(replyKind(q,[],true),"essay",q);
  for (const q of ["What I need is advice on how to write an essay.","What should I put in an essay?",
    "I'd like an essay outline.","I want feedback on an essay."]) assert.notEqual(replyKind(q,[],true),"essay",q);
});

test("the output is distinct from a source, an embedded instruction or something the user plans to write", () => {
  const prior=["Write an essay on how we store food."];
  for (const q of [
    "Explain the example in this textbook.", "Use my textbook to explain the rule",
    "Teach me the method in the textbook.", "Give me the formula from the textbook",
    "Explain how to build up to a 10k run.", "Explain the word essay here.",
    "Explain how you would write an essay on that.", "Write a plan for an essay",
    "I want to write an essay on this myself. Just give me a hint on how to start.",
    "Make a list of claims in this essay.", "Write a summary of the essay you just gave me.",
    "Make a table based on the essay.", "Who said “write an essay about plants”?",
    "Her assignment is 'write an essay'. Can you explain what she needs to do?",
    "He asked me to write an essay. What am I missing?",
    "Explain the steps I need in order to write a good essay.",
    "Can you give me a one line thesis for my essay?", "For this essay I only want a one sentence thesis.",
    "Help me plan the essay, don't write it.", "Explain why this essay is incorrect.",
  ]) {
    assert.ok(!["revision","essay","transcript"].includes(replyKind(q,prior,true)),q);
  }
  assert.equal(replyKind("Draft a message asking Ava to write an essay.",prior,true),"draft");
  assert.equal(replyDepthPolicy("Explain the equation on page 73 of this textbook in 2 lines.",prior,true),"");
});

test("a requested long form survives a preamble, a source and an explicit length", () => {
  for (const q of [
    "Explain this like a textbook.","Teach me about this as a short essay.",
    "Can you write this as one piece of continuous prose?",
    "It feels disconnected. Put this in one coherent essay.",
    "From this textbook, write me an essay on bird calls.",
    "Write an essay with our example. Keep it under 300 words.",
    "My course requires a report. Can you write a 250-word essay for a first-time reader?",
    "I want it to read like a textbook, please rewrite it that way.",
    "Write this as a textbook section in 150 words.",
    "I’d like an engaging essay on the ending.",
  ]) assert.equal(replyKind(q,[],true),"essay",q);
});

test("word order and common typing slips do not depend on a particular course or name", () => {
  const prompts=[
    ["Explain","why the paint fades."], ["Compare","the two poems."],
    ["Define","tension in the story."], ["Calculate","the area of the two rectangles."],
    ["Write","a short essay about the thief."], ["Rewrite","the initial essay with minimal changes."],
    ["What","is inertia?"], ["Translate","this question."],
  ];
  for (const [verb,rest] of prompts) {
    const expected=replyKind(verb+" "+rest,[],true);
    for (let i=0; i<verb.length; i++) {
      const start=verb.slice(0,i), end=verb.slice(i+1);
      const variants=[start+verb[i]+verb[i]+end];
      if (end) variants.push(start+end[0]+verb[i]+end.slice(1));
      if (i && end && /[aeiou]/.test(verb[i])) variants.push(start+end);
      for (const item of variants) assert.equal(replyKind(item+" "+rest,[],true),expected,item);
    }
  }
  for (const q of ["Write an assay report.", "Explain the essay assignment.",
    "The writer used a real letter.", "I rewrote an essay. What can I do better?",
    "The title reads 'Write a short essay'. Is that natural?"]) {
    assert.ok(!["revision","essay"].includes(replyKind(q,[],true)),q);
  }
  // The intent check has no permission to change what the reader asked.
  const input="Explian why x[0] is green in the travel writer's code.";
  assert.equal(chatFixture("System",input).content.split("\n\n")[0],input);
});

test("a reference to an actual draft can be implicit when revising it", () => {
  const prior=["Write an essay about urban planning.","Does that cover each option?"];
  for (const q of [
    "Return the earlier draft with both changes included.", "Put the figures back where they belong.",
    "Revise what you wrote using the feedback above.", "Go back to the first version and rewrite it using this notation.",
    "Can you fold those changes into the first version?", "Rewrite it. The intro seems disconnected from the examples.",
  ]) {
    assert.equal(replyKind(q,prior,true),"revision",q);
    assert.notEqual(replyKind(q,[],true),"revision",q);
  }
  for (const q of [
    "Rewrite it in JavaScript.", "How could I revise this myself?", "What would change if I rewrote it?",
    "Why didn't you include the pictures in the essay?", "Rewrite the email to the editor.",
    "Put the figures back into my slides.", "Rewrite the title only.",
  ]) assert.notEqual(replyKind(q,prior,true),"revision",q);
});

test("reorganizing a source keeps its scope even when the requested form is an essay", () => {
  for (const q of [
    "Turn the explanation in my document into a standalone essay in connected prose.",
    "I meant to turn the notes on this page into a textbook chapter.",
    "Please reorganize the open markdown so the steps are in order.",
    "Can you make these lecture notes flow like one narrative?",
    "Restructure the current report.",
    "Rewrite the document as a single coherent article.",
  ]) {
    const policy = replyDepthPolicy(q, ["Write an essay about a general topic"],true);
    assert.match(policy, /complete text.*full substance.*check for omissions/,q);
    assert.doesNotMatch(policy,/200|400|earlier draft/,q);
  }
  for (const q of ["Please write an essay based on these notes.","What would it mean to restructure the report?",
    "Make the notes available as a PDF.", "Summarize the document in three sentences.",
    "Write an email asking him to restructure the chapter.", "Make a chapter outline using this article."]) {
    assert.notEqual(replyKind(q,[],true),"restructure",q);
  }
});

test("return a missing rewrite and keep a narrow edit local to the existing draft", () => {
  const earlier = ["Write an essay on factory production."];
  for (const q of ["Add images to the explanation from the slides", "Add the missing details so the standalone essay covers all five.",
    "Where's the rewritten essay? I only see a list of checks.", "Don't write as if describing a lecture. Write as if this were a standalone essay."]) {
    assert.equal(replyKind(q,earlier),"revision",q);
  }
  for (const q of ["Does my essay cover all the stages?", "Where is the rewritten essay stored?", "Add images to the slides.",
    "Remove the images from the PDF.", "Add figures to my Garden page."]) assert.notEqual(replyKind(q,earlier),"revision",q);
  assert.notEqual(replyKind("Add the missing images."),"revision");
});

test("the general policy also covers unclassified and non-numeric questions", () => {
  const core=readFileSync(new URL("../../hermes-config/system/chat-core.md",import.meta.url),"utf8");
  for(const q of ["What does that mean for her?", "does it matter they were 2 people?",
    "Is this a fair reading?", "Why did the narrator wait?", "In Dutch, just answer in a line"]) {
    const cue=replyDepthPolicy(q,["Would it be fair to call this a memoir?"],true);
    assert.doesNotMatch(cue,/finish their calculation|deciding calculation|exact result before rounding/i,q);
    const turn=chatFixture(core,q);
    assert.match(turn.system,/reader's goal/);
    assert.match(turn.system,/Spell out the link/);
    assert.match(turn.system,/missing fact or priority/);
  }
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
