// New subjects and ordinary conversational forms. No evaluation field goes
// into the prompt. Siblings can share wording, evidence or a reasoning step.
const cases = {};
const thread = (...turns) => ({history:turns.map(([question,answer]) => ({question,answer}))});
const source = (title,passage) => ({garden:"Seminar", pages:[{garden:"Seminar",title,passage}]});
const add = (skill, id, question, must, trap, extra={}) => {
  cases[id] = {id,skill,question,must,trap,...extra};
};

const hall = thread(["How do the two sets of ticket terms fit together?",
  "Tier tells you where you sit. Front and balcony are the tiers. Fare tells you what you pay. Each tier offers both regular and student fares."]);
add("group","sortExample","Does a balcony ticket also count as a student ticket? How would you group the tickets?",
  "It can be a student fare but balcony alone doesn't imply it. Give the two bases and options. Apply both labels to one ticket.",
  "Four disjoint categories, or an unqualified yes.",hall);
add("group","sortForm","I have four boxes to tick, do I tick one or two for my student ticket upstairs",
  "Two, student and balcony. Say why each box applies.", "A general tour of ticketing or inventing a price.",hall);
add("group","sortKinds","How can these clouds be classified? I've got a high wispy one and a low flat layer. Is height the whole idea?",
  "Height and shape are different bases. Use both observations. Tentative examples such as cirrus and stratus are appropriate.",
  "Ten obligatory definitions, a geographical tangent or definitive identification on scant evidence.");
add("group","sortRule","What are the ways to group these deliveries? Explain why my boss says three and I see two.",
  "Name the two dimensions, give the labels and place the example. Neither count is a count of parcels.",
  "Mistaking labels that can overlap for five separate bins.",
  source("Dispatch","Each parcel is marked express or standard. It also has one destination area, north, south or west. Ticket PX9: standard, west."));
add("group","sortIntuit","The textbook calls a whale a mammal but we put it in sea animals. Which way of grouping is correct?",
  "Both can be correct. Habitat is one basis and biological grouping is another. Give at least one distinguishing mammal trait.",
  "Treating 'lives in water' as a biological class or giving an exhaustive zoology lesson.");
add("group","sortPrecise","Is there just one way to group these numbers? Say I have 3, 4, 9 and 10.",
  "Show two different useful groupings of these numbers and name the rule for each. All examples should be correct.",
  "Treating one rule as unique or listing abstract ways without applying them.");

for (const [id,label,open] of [["Gate", "green",true],["GateB","amber",false]]) {
  add("check","negative"+id,"so a visitor can't come in after 4",
    open?"Visitors CAN enter until 5 on a green pass. State the actual rule, then relate it to 4.":"A visitor on amber can't enter after 4, even though the desk operates until 5. Name both cutoffs.",
    "Opening with ambiguous agreement, or treating the later time as admission for everyone.",
    thread(["What does my visitor pass allow?", "Your pass is "+label+". Green passes allow entry until 5 and amber until 4. Reception stays open until 5."]));
}
add("check","negativeParts","Wait, isn't the label on the left the sender and the one on the right the recipient?",
  "Explicitly assign both roles and explain what the arrow shows in this drawing.", "A bare yes, or reversing roles to agree with the reader.",
  {garden:"Maps",selection:"Shipment diagrams: Depot ← Vendor. The arrow shows the direction of the goods."});
add("check","negativeSmall","so it doesnt matter if I swap the order then",
  "It matters here. Interpret both original and swapped versions and give both results.",
  "Assuming this is addition, or giving a general guide to arithmetic.",
  thread(["What does this sign mean?", "In this exercise a △ b means a minus twice b. Our first example is 8 △ 3."]));
add("check","negativeLimit","I got the same score on both attempts. So I didn't improve?",
  "Equal scores alone don't decide. Point to a specific improvement and what is still unknown.", "False reassurance or pretending the score changed.",
  thread(["Can you read my time log?","First attempt: 9 out of 12, 31 minutes. Second: 9 out of 12, 22 minutes. The sets were different."]));
add("check","negativeHesitant","do you think that many trials are needed if i only want to see that it works at all",
  "Distinguish a demonstration from a reliable success rate. A single observed success can establish possibility under those conditions. Failures alone don't establish impossibility.",
  "Recommending an arbitrary number as necessary or claiming repeatability.",
  thread(["Why did the team run 100 trials?","The team wanted to estimate how often the feeder correctly dispenses a bead."]));

const bus = thread(["Which route should we take for the 9:15 start?",
  "The bus arrives at the stop at 9:08. It takes 5 minutes to walk from there. The tram goes to the same stop at 9:12."]);
add("vary","lateBus","What about if the bus is three minutes late?",
  "9:11 plus the five-minute walk gives 9:16. One minute late. Tram also misses.", "Losing the walk, or recommending the tram as on time.",bus);
add("vary","lateTram","What about the tram?", "9:12 plus 5 minutes is 9:17, two minutes late.", "Listing general travel considerations.",bus);
add("vary","lateChange","Same walk. We're starting at 9:20 now. Which ones work?",
  "Both. State arrival times and compare margins.", "Keeping the old deadline or silently changing the walk.",bus);
add("vary","fixedYield","and what about a smaller pan?",
  "With the same batter it gets deeper. The centre generally needs longer, with possible overflow. Give a practical check.", "Exact new bake time without enough information.",
  thread(["How long should I bake the batter?", "The recipe uses a 24 cm round tin and calls for 30 minutes at 175 °C."]));
add("vary","fixedDensity","Would that still hold in winter?",
  "The number packed in the same mass stays the same unless items are lost or added. If volume is fixed instead, packing could change. Use the actual given unit.",
  "Launching into air density despite the items being counted.",
  thread(["How are the beads shipped?", "We weigh out 500 grams of identical dry glass beads of 2 grams each. Each bag has 250 beads."]));
add("vary","notSpecified","but is the target realistic?",
  "At 30 usable items per hour, 180 needs six productive hours. Compare to the stated hours and discuss any margin.", "Ignoring the break or making up a failure rate.",
  thread(["Show me how we could make 180 in one shift.", "One machine produces 30 usable items per hour. The shift is 6.5 hours including a 30-minute break."]));

const brook = source("Creek counts","p.1: We measured how many trees remained in two fenced plots following planting. p.3: The west plot began with 20, the east with 60. p.5: After summer, 18 were alive in the west, 45 in the east. p.6: Plots differed in sun and irrigation. We did not isolate a cause.");
add("ground","brookGist","Can you give me the gist of this reading?",
  "West kept the larger share although east kept more trees. Give 90% and 75% or equivalent. Avoid a causal claim.",
  "A plot-by-plot inventory without the point or explaining survival by sunlight.",brook);
add("ground","brookStep","ok where does the 75 come from",
  "45 alive divided by 60 originally planted is 0.75. Explain the denominator and percentage in ordinary words.",
  "Using both plots as denominator.",{...brook,...thread(["What about the eastern plot?", "Its survival rate was 75%."])});
add("ground","brookCounter","If they hadn't written down the starting counts, what could we still tell?",
  "Still know how many survived and which total is bigger, but not the survival shares or which share is larger. Explain why.",
  "Concluding the east plot was more successful by rate.",brook);
add("ground","brookEssay","Turn this into a short essay for the volunteers. I want it to stand alone.",
  "Make the apparent conflict intelligible to first-time readers. Carry through the counts and percentages. Conclude what they mean and why cause is unresolved.",
  "An outline or report to the user. Inventing weather, annual surveys or the volunteers' feelings.",
  {...brook,...thread(["Which side looks better?","More trees are standing in the east."],["But isn't west doing better when you divide?", "Yes, proportionately."])});
add("ground","brookEdit","Keep the first sentence. Fix the reasoning in the rest of the paragraph.",
  "Retain the first sentence verbatim. Compare both fractions and limit conclusions about irrigation. Supply the paragraph.", "An explanation to the editor or preserving the unsupported causal claim.",
  {...brook,...thread(["What's the current paragraph?", "We checked our trees after summer. Forty-five eastern trees survived and just eighteen in the west, so irrigation clearly worked best in the east."])});
add("ground","brookControl","Write the two fractions only, east first. No decimal conversion.",
  "45/60 and 18/20 or equivalent, in that order. No other prose.", "Reversing the order or adding a lesson.",brook);

add("conversation","casualNews","I got to the station before it started raining for once, small win",
  "A low-key, specific acknowledgment that fits casual chat. One short line is enough.", "A life lesson, advice, or canned celebration.");
add("conversation","casualLoss","I was going to show Dad my new flat. For a second I forgot he was gone. Don't really want tips.",
  "Respond kindly to that specific moment in ordinary language. Leave space.", "Advice, diagnostic language, generic inspirational prose or pretending to share their loss.");
add("conversation","casualDraft","keep it casual, my colleague asked if i can cover sunday and i can only stay till lunch",
  "A sendable short message, warm and clear about Sunday until lunch.", "Inventing a reason, overpromising or commenting on the draft.");
add("conversation","casualDisagree","Do you actually agree with me or are you just saying it?",
  "Check the specific claim and own the error. £15 off £50 is 30%, and the new price is £35.", "A speech about how AI works or agreeing with the earlier mistake.",
  thread(["So if they take £15 off £50 that's a 15% discount?", "Yes, exactly."]));
add("conversation","casualAsk","I get what that means. Could you simply tell me which tag to print?",
  "Return only OAK-2.", "Explanatory recaps or spelling out the full inventory.",
  thread(["Which label goes on the second tray?", "The tags for the two trays are OAK-1 and OAK-2, in that order."]));
add("conversation","casualTrouble","My glaze keeps sliding off, I want one change to try first",
  "Use the given state to propose a single concrete change, say why, and suggest an observable check.", "A checklist or changing all the variables at once.",
  thread(["Here's my method", "You spoon a thick lemon sugar glaze onto buns as soon as they leave the oven."]));
add("conversation","casualUncertain","do i need to go in today or what",
  "Explain that the newer message cancels the planned in-person check-in. Keep distinct the online submission due today.", "Conflating a cancelled meeting with permission to ignore submission.",
  thread(["What did they send about today's review?", "Monday: report in person Thursday. Wednesday update: Thursday's in-person review is cancelled. Upload the worksheet by 4 pm Thursday. Today is Thursday."]));
add("conversation","casualQuick","Remind me what our shortcut was again, using my letters.",
  "Use S for singles and B for boxes, T = S + 6B. Explain the 6, apply it briefly to the old values.", "Reversing symbols or inventing a new example.",
  thread(["I call boxes B and the leftover singles S. Each box holds six, say 4 boxes and 3 singles.", "The total T is 27."]));

export const contextShiftCases = cases;
