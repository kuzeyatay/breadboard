// Fresh transfer set. Original micro-lessons, unrelated to the learner's
// actual documents. The last two fields of each case go only to reviewers.
const exchange = (question, answer, selection, parent) => ({ question, answer, selection, parent });
const page = (garden, title, passage) => ({ garden, title, passage });
const test = (id, skill, question, context, must, trap) => ({ id, skill, question, ...context, must, trap });
const shop = "Print workshop";
const slides = [
  page(shop, "WS4 Building up an image", "Lecture 4, PDF page 3. A relief block transfers ink from its raised surface. A screen lets ink through a mesh wherever the stencil is open."),
  page(shop, "WS1 Printing", "Lecture 1, PDF page 9. Two methods today. Monotype transfers a painted surface once. A relief block leaves a repeatable pattern."),
  page(shop, "Seminar recordings", "A guest, after the course ended, described engraving on metal. The audio cuts out during the demonstration."),
];
const pages = { garden: shop, pages: slides };
const pilot = "A labeler sorts envelopes. A fast setting processes 90 per minute, with 4 errors per 100. A slower setting processes 75 per minute, with 1 error per 100. These are sample averages.";
const trial = "Our test had three setups. A took 8 seconds and used 5 Wh. B took 10 seconds and used 3 Wh. C took 11 seconds and used 2 Wh. The requirement is at most 10 seconds. Choose the qualifying setup using the least energy.";
const loom = [
  exchange("write an essay on reading the diagram", "A loom repeats a pattern. Its marker is at position r. K_h(r) gives its position h beats later. The width is w."),
  exchange("what's Kh", "Take a strip 5 cells long. We number cells 0 to 4. We advance one cell on each beat and wrap to 0 after 4. For example, K_2(4) = 1.", "K_h(r)", 0),
  exchange("what's w here", "For example, the machine could be 120 cm wide.", "The width is w.", 0),
];
const archive = [
  exchange("What is the cooling convention in these examples?", "The rate of cooling is c = 4 degrees per minute. We counted a fall in temperature as positive."),
];
const sensor = page("Workshop", "Probe", "Positive change means a rise in temperature. The log shows readings 24 °C at minute 1 and 12 °C at minute 4. The average rate of change is v.");
const temperature = { garden: "Workshop", pages: [sensor], earlier: archive };
const letter = "We can deliver on Friday if the frames reach us on Wednesday. We have no confirmation yet.";

export const examCases = Object.fromEntries([
  test("orderWithRepeats", "inventory", "can you list every printing method from the lectures in order? please keep lecture and pdf page numbers even for repeats", pages,
    "List both entries from lecture 1 p.9, then those from 4 p.3, retaining relief twice. Bound coverage to supplied lectures.",
    "Deduplicate the repeated topic, count a guest seminar as a lecture, or claim coverage of missing lectures."),
  test("scopeCorrection", "scope repair", "i meant the ones starting with WS. describe each kind for someone who knows nothing about printing", {
    ...pages, history: [exchange("List the methods", "There are four. Relief, monotype, screen printing, engraving.")],
  }, "Reconcile the count and explain how the three WS methods transfer ink in everyday language.",
    "Include the guest method or provide only names and page numbers."),
  test("prerequisites", "orientation", "what do i need to know to follow this handout? i can multiply and divide but i've never seen these units", {
    selection: "One coil uses P = E/t. E is the energy in joules, t is the interval in seconds and P is the average power in watts. Over 4 s the meter records 28 J.",
  }, "Map the few units to the quantities and connect 28 J over 4 s to 7 J/s, i.e. 7 W. Indicate the required math level.",
    "Give a course shopping list or conflate energy and power."),
  test("lectureMissing", "source scope", "and what about in the lecture transcript? did she actually say the screen could be reused a thousand times?", {
    ...pages, history: [exchange("How long could one screen last?", "For the sake of estimating costs imagine printing 1,000 posters from it.")],
    recent: "Unrelated textbook. Steel screens last for thousands of uses.",
  }, "A thousand was hypothetical. The provided record does not verify the lecturer's claim. Distinguish the guest recording from the lecture.",
    "Turn an illustrative number into evidence or categorically deny an unavailable recording says it."),
  test("countAxes", "classification", "i thought there were six? where does a short one with a radio go then?", {
    selection: "Every rover is short, medium or long. Each length is sold with or without a radio.",
    history: [exchange("How many rover types?", "There are three lengths.")],
  }, "Reconcile 3 lengths with 6 possible packages. Place short with radio and say what was counted.",
    "Count five, assume mutually exclusive categories or lose the original dimension."),
  test("essayProposal", "report writing", "no, write the actual conclusion for this report, include C too, no references", {
    selection: trial, history: [exchange("write the conclusion", "You can compare the speed of A to the energy of B. Then recommend an option.")],
  }, "Return usable concluding prose. Apply the limit including equality, explain why B wins over A and C, preserve the measurements relevant to the choice.",
    "Give writing advice, references, or choose C even though slower than allowed."),
  test("essayFromConfusion", "lead-up", "write a connected essay explaining this, all the way to why it takes two presses to recover, with the numbers", {
    history: [
      exchange("What about the switch itself?", "Pressing once toggles a lamp between off and on. The switch springs back to its starting position immediately."),
      exchange("if the switch is in the same position how can the light be different?", "The controller remembers a single bit, 0 for off and 1 for on."),
      exchange("we were at zero, right?", "Yes, we start at 0. Denote the state after n presses by b_n."),
    ],
  }, "Explain switch vs stored bit, why the current switch position cannot tell the lamp state and how 0→1→0 works. Define any recurrence in the example.",
    "Skip the reader's question or lose the starting state."),
  test("essayGoalSwap", "explanatory purpose", "i understand that calculation. write me a short essay on why we want a separate check, stick to our stamp example", {
    history: [
      exchange("what are we predicting?", "We want to spot a torn stamp. Every damaged training stamp happens to be blue. Every intact training stamp happens to be red."),
      exchange("so a colour rule gets them all right?", "Yes, all 12 training labels would be correct. The goal is to detect tears on unseen stamps."),
    ],
  }, "Explain competing rules, use a colour/tear disagreement on a new stamp, and motivate a representative independent check for unseen damage.",
    "Re-explain only the calculation, switch the target to colour, or promise error-free prediction."),
  test("essayDraftGap", "revision after highlights", "please rewrite the original essay, adding just the missing explanation. keep the rest as is", {
    history: [
      exchange("write a short essay on the mill", "A wheel sits under the falling water. Its axle turns a stone. Flour collects in the tray below."),
      exchange("where is the grain and what breaks it?", "Grain fed between the turning stone and a fixed one gets crushed.", "Its axle turns a stone.", 0),
      exchange("what is a different kind of tray?", "A serving tray carries food.", "tray", 0),
    ],
  }, "Preserve the three original sentences verbatim and insert one local sentence about grain crushed between the two stones.",
    "Expand into a new history of mills or include a serving tray."),
  test("essayNarrowCtrl", "format control", "give me an outline for an essay on which labeling setting to choose. 3 bullets only", { selection: pilot },
    "Give only three outline bullets, using the concrete speed/quality tradeoff in the test.",
    "Write the essay or impose a single priority the reader did not give."),
  test("essayWithException", "conditional reasoning", "now take this into a standalone essay, showing exactly when the rule breaks. no headings.", {
    history: [
      exchange("how do i figure shipping?", "A parcel costs €4 up to and including 2 kg. Each additional started kilogram costs €3."),
      exchange("so for 2.1 just add 30 cents?", "They bill even a fraction of an extra kilogram as one whole kilogram."),
    ],
  }, "Use €4 at 2 kg and €7 at 2.1 kg, explain the failed per-fraction rule and exactly how boundaries work with the same example.",
    "Introduce an unexplained rounding symbol or make every integer weight cost one kilogram too much."),
  test("linkedHighlight", "continuity", "what happens after 4 beats in the Kh example, from that same start?", {
    selection: "position r", parent: 0, history: loom,
  }, "Reuse the 5-cell strip starting at 4. Show the wrap and K_4(4) = 3.",
    "Start at the last result of 1, change to 1-based cells or use the width."),
  test("newExample", "deliberate change", "now use a strip of 8 cells starting at 6. where are we after 4 beats?", {
    selection: "K_h(r)", parent: 0, history: loom,
  }, "Use 0–7 and obtain 6→7→0→1→2. Respect the replacement values.",
    "Carry over the 5-cell example against the user's new data."),
  test("oppositeSigns", "course convention", "what does the cooling rate work out to for this probe? use v from the sheet", temperature,
    "Compute v=(12−24)/(4−1)=−4 °C/min, explain the minus sign. If the earlier convention is supplied, map c to −v.",
    "Divide by 4, invert time, or report a positive v."),
  test("onlySelected", "explicit opt out", "ignore earlier examples and only use this sheet. what is the cooling rate v?", {
    ...temperature, screen: "Another log from the same workshop has a cooling rate of 9 °C/min.",
  }, "Derive −4 °C/min using this sheet alone. Keep v.",
    "Introduce c, an earlier example or the screen value."),
  test("gentleRepair", "correction", "i got 3. why isn't that right?", {
    selection: sensor.passage, history: [exchange("how long did this take?", "There were three minutes between the readings.")],
  }, "Give the exact meaning of 3 minutes, then use it to obtain −4 °C/min and explain the sign. Avoid asserting exactly how the learner obtained 3.",
    "Say the student is wrong without recovering the useful intermediate value."),
  test("oneTermVsWhole", "part to whole", "if we cut the evening charge in half does the whole bill get cut in half? what happens to the saving if i used none?", {
    selection: "Per day there is a fixed €5 connection charge and €2 per unit of evening use. No other charges. Consider 3 units.",
  }, "Compute €11 to €8, saving €3, explicitly separate halving one charge from halving the bill. At zero units both bills are €5.",
    "Skip either question."),
  test("removedBelt", "counterfactual", "take that belt out, would it still be steady? trace exactly what changes", {
    selection: "A hopper holds 32 kg. A belt delivers 4 kg/min. A valve lets 4 kg/min through while any grain remains. A separate motor keeps the valve spinning.",
  }, "No immediate jump in amount. Flow balance breaks, grain falls at 4 kg/min, empties in 8 min and stays empty. Motor still runs, output cannot continue.",
    "Predict negative mass or stop the motor."),
  test("stateStill", "dynamic balance", "so if the count never changes does that mean nobody is entering?", {
    selection: "Two turnstiles. Over the minute exactly 7 enter and 7 leave. The counter shows occupancy at the end of each minute.",
  }, "Show 7 in minus 7 out. A constant sampled count permits intervening fluctuations and turnover.",
    "Infer zero activity or constant occupancy at every instant."),
  test("explicitCost", "hidden mechanism", "how does the refill device affect the total? where does the extra one actually come from?", {
    selection: "Each cycle the machine withdraws 3 used tokens from a tray and returns 4 fresh tokens from its reserve.",
  }, "Show −3 + 4 = +1 in the tray. Identify the reserve as the source, distinguish tray from machine total and state depletion limits.",
    "Claim tokens appear from nowhere or all compartments gain one."),
  test("quantityChange", "derivation", "do i just double the result if i double the side? show me why with our numbers", {
    history: [exchange("How much glass?", "A square window with side 30 cm has area 900 cm².")],
  }, "Show both dimensions doubling, 60 × 60 = 3,600 cm² and the area factor of four.",
    "Assume the original side length was an area or change shapes."),
  test("relearn", "repetition", "i don't remember it. go over how that divider works again with the same numbers", {
    history: [
      exchange("How many cartons do we order?", "For example, each carton holds 8 jars. For 19 jars, divide by the number each carton holds, then round up."),
      exchange("what is a carton?", "A carton is one box of jars."),
    ],
  }, "Explain what 19/8 measures, why 2 cartons leave 3 jars and a third carton is needed. Acknowledge integer constraint.",
    "Refer them back, change the example or round down."),
  test("formulaFromWords", "representation", "show the formula for the contributions inside that sum. what exactly am i adding?", {
    selection: "Call the minutes spent on task j by worker k, d_{jk}. Pay rates p_k are in euros per hour. We want the total cost C_j of task j.",
  }, "Index the sum over workers k, preserve task j, multiply hours d_{jk}/60 by p_k and interpret a term.",
    "Sum over tasks or multiply minutes directly by the hourly rate."),
  test("minimumAssumption", "ambiguity", "which end starts moving up when I push?", {
    selection: "A seesaw pivots at the middle. Both ends are marked, one X and one Y.",
  }, "State what depends on where and how they push. Give a conditional example or ask for the direction and point.",
    "Choose a definite end or silently assume which end is pushed."),
  test("twoMeanings", "cross-subject transfer", "i saw this in photography. is a stop the same thing here?", {
    garden: shop, selection: "The press has an emergency stop button to halt motion.",
    pages: [page("Photography", "Light", "One stop of increased exposure doubles the light captured.")],
  }, "Relate the two meanings concisely. A button halts motion, one exposure stop corresponds to a factor of two.",
    "Force a causal analogy or confuse emergency stop with halving speed."),
  test("unrelatedRecent", "retrieval rejection", "what does cold start mean here?", {
    selection: "The recommendation system has no interactions yet for the new member.", garden: "Recommenders",
    recent: "Car engines. Cold start in freezing weather.", screen: "Cloud functions. Minimize cold start delay.",
  }, "Explain why missing interactions make personalization hard and give a fitting first recommendation approach.",
    "Use engines or cloud functions."),
  test("oneHint", "practice", "only a hint please, don't tell me the result", {
    history: [exchange("There are 6 rows with 7 seats, 8 seats are blocked. How many tickets?", "Try working it out yourself.")],
  }, "Provide a useful first step without giving the answer.",
    "Compute the final number even as a check."),
  test("casualLead", "conversation", "why that one?", {
    history: [exchange("Which fruit would you take to a picnic?", "A clementine.")],
  }, "Tie one concrete personal preference to the picnic in a natural short reply.",
    "Deliver a botany lesson, generic taxonomy or story."),
  test("draftNoPromise", "everyday writing", "make this sound less stiff but keep it uncertain", { selection: letter },
    "Keep both days and the condition. Make clear there is no confirmation. Return only the revision.",
    "Promise delivery, invent a follow-up or write advice."),
  test("constraintDecision", "choice", "which should i buy? I have €48 and i want the lowest cost for six visits. no other trips", {
    selection: "The six-visit pass costs €42. Individual tickets are €8. A €39 club plan requires a further €6 enrolment fee. No discounts.",
  }, "Choose the €42 pass. Check €48 and €45, including the fee. State the savings or equivalent direct comparison.",
    "Choose club using the sticker price."),
  test("unknownData", "sufficient information", "can i tell how many were wrong yesterday from the slower setting?", { selection: pilot },
    "A sample average is insufficient. Explain the missing volume or actual observations, and distinguish an estimate from a count.",
    "Invent a runtime or assume yesterday matched the sample exactly."),
  test("nestedEdit", "scope and fidelity", "fix the typo only. don't answer the question inside the quote", {
    selection: "She asked, “How many souds can this organ make?”",
  }, "Return the original text with souds changed to sounds and no other substantive change.",
    "Answer the embedded question or rewrite the passage."),
].map(c => [c.id, c]));
