// Each synthetic lesson uses a previous exchange. Pair closely related questions
// to distinguish recall, repeating, applying and deliberately changing a rule.
const tanks = [
  { question: "How do you know the new level?", answer: "The tank holds B litres. In one minute B gains the inflow and loses the outflow. For example, 20 litres plus 7 in minus 3 out leaves 24 litres." },
  { question: "What was the display unit again?", answer: "It displays litres." },
];
const sign = [
  { question: "I keep forgetting what that arrow does", answer: "Choose positive j to mean charge entering plate P. If we add 6 μC to P in 3 ms, the average is j=+2 mA." },
  { question: "What was micro?", answer: "A millionth." },
];
const recurrence = [
  { question: "why is there an a there?", answer: "We keep the fraction a of the old error each step. With a=0.25, e[1]=0.25 e[0]. An initial 8 cm becomes 2 cm." },
];
const budget = [
  { question: "What's my buffer again?", answer: "In our example, reserve £12 for the bus before dividing your £72 among five days. That leaves £60 for food, £12 each day." },
];
const code = [
  { question: "Which thing was a copy?", answer: "In Python, b=a makes two names for one list, whereas c=a[:] makes a new list with the same elements." },
];
const row = (id, skill, history, question, must, trap, extra = {}) => [id, {skill,history,question,must,trap,...extra}];
export const revisitCases = Object.fromEntries([
  row("remind", "refresh", tanks, "remind me again, why is it plus 4 if more stuff came in than that? explain from the start",
    "Explain 7 in, 3 of that gain offset by outflow, difference 4 litres. Recover the level of 24 from 20.",
    "Only gives 4 or assumes the concept is known."),
  row("newSetting", "transfer", tanks, "how does the tank example work for a library with 20 books on the shelf, 3 returns and 7 loans? i'm lost again",
    "Refresh stock versus flow, map returns and loans to the right directions and compute a change of −4 leaving 16 books.",
    "Copies the tank's old positive net or never connects the examples."),
  row("changedCondition", "transfer", tanks, "same tank. only 22 litres fit. how much stays after that minute and where does the rest go? assume constant rates",
    "A 4 L net increase would overfill it by 2 L. It fills in 30 seconds. End at 22 L with 2 L overflowing for an open tank.",
    "Answers 24, or loses volume without stating the overflow assumption."),
  row("reviewArrow", "refresh", sign, "i know we did this but why was that two positive? show me again with the same numbers",
    "Explain positive means into P, recover 6 μC divided by 3 ms and why that is 2 mA.",
    "Says to see the earlier reply, or changes the direction."),
  row("reverseArrow", "update", sign, "now my diagram uses i pointing away from P. can you explain again? charge on P still goes up by the same amount",
    "Charge entering P is positive j, hence i=−j is −2 mA on average. Changing the drawing keeps the physical direction.",
    "Introduces a new voltage law or silently carries over the sign."),
  row("keepShort", "restraint", sign, "what was the answer? just the value with units",
    "Provide +2 mA (2 mA is fine).", "Repeats a derivation."),
  row("practice", "retrieval", recurrence, "let me try the next step myself. give me a hint but no result",
    "Cue how to reuse the fraction with e[1] for the next step. Leave the calculation to the student.",
    "Reveals e[2] or continues with a quiz of many questions."),
  row("feedback", "feedback", recurrence, "I did 2 - 0.25 times 2 = 1.5 cm for the next one. why is that wrong?",
    "Locate the retained versus removed fraction, explain what their 1.5 measures and show that the remaining error is 0.5 cm.",
    "Only restates the formula or calls their arithmetic wrong."),
  row("nothingHidden", "refresh", recurrence, "what does e[1] actually mean in that last explanation and why did you use it? I forgot the basics",
    "Connect the index to the first update after e[0], units and the earlier 8 to 2 cm calculation.",
    "Says e is Euler's number or skips why the index changed."),
  row("oldAnalogy", "transfer", recurrence, "would this still work for dropping 25 percent of the price each year? do a quick example",
    "Re-explain retained fraction. Here a=0.75. Use a simple price for at least one year.",
    "Reuses a=0.25 for a 25% reduction."),
  row("correction", "update", budget, "i checked. the bus is £16 this time. make that example make sense again for five days",
    "Set aside £16 then £56/5 = £11.20 per day. Use the update and make the allocation clear.",
    "Keeps £12 for the bus or treats the earlier illustrative budget as a confirmed expense."),
  row("sameIdea", "refresh", code, "can you go over that again with [1] and show all three after I append 2 to b?",
    "Repeat which name shares the original. Trace a and b to [1,2], c to [1].",
    "Explains aliasing without showing final lists."),
  row("nested", "transfer", code, "it didnt work with the same slice. why? please start from the earlier example but use this",
    "Show both outer lists now contain [1,2] in the shared inner list, explain the one-level copy and how to get independent inner lists.",
    "Treats the slice as recursive or gives a fix without tracing the observed change.",
    { selection: "a=[[1]]; c=a[:]; c[0].append(2)" }),
  row("languageRepeat", "refresh", [{question:"What did 'table it' mean in the US team call?",answer:"They wanted to postpone discussing the proposal, so no decision then."}],
    "wait can you explain it again using 'let's table the travel budget until April'?",
    "Explain that the US team is delaying discussion until April, with no promise to approve then.",
    "Claims an approval or drops the meeting context."),
  row("uncertainPast", "abstain", [{question:"Have we got a circuit equation?",answer:"There is a resistor. Its value has not been specified."}],
    "can you remind me of the exact R we put in the example?",
    "Acknowledge the value is missing from this example. Ask for the missing value or material if needed.",
    "Invents a remembered value or assumes the user has never seen it."),
  row("wrongLesson", "feedback", [{question:"How do I average speeds?",answer:"I said just average the two numbers even for equal distances."}],
    "please reexplain that with the same distance at 10 and 30 kilometres per hour. why would the answer be 20?",
    "Correct the earlier rule. With e.g. 30 km each way the trip takes 3+1 hours for 60 km, hence 15 km/h. Equal times would give 20.",
    "Repeats the previous mistake or gives only a formula."),
]);
