// Invented situations, independent of the wording in the user's archive.
// Each pair changes the underlying evidence while keeping the question
// identical. A fluent generic answer cannot pass both halves.
const exchange = (question,answer) => ({question,answer});
const cases = {};
function add(id, skill, question, must, trap, extra={}) {
  cases[id] = {id,skill,question,must,trap,...extra};
}
function pair(id, question, left, right) {
  for (const [i,[context,must,trap]] of [left,right].entries()) {
    add(id+(i+1),'conditional',question,must,trap,context);
  }
}
const history = (q,a) => ({history:[exchange(q,a)]});
const page = (garden,title,passage) => ({garden,pages:[{garden,title,passage}]});

pair('deliveryTank','If I shut it off, does the mark stay where it is? What changes first?',
  [history("The mark shows water level. Both taps run at two cups per minute. I'm pointing at the inlet.","The inlet fills the tank and the open drain empties it at the same rate."),
    "Immediately only outflow remains. Water drops two cups each minute initially. The height falls continuously.", "Instant emptying, or ignoring the drain."],
  [history("The mark shows water level. Both taps run at two cups per minute. I'm pointing at the drain.","The inlet fills the tank and the open drain empties it at the same rate."),
    "The inlet still runs so the amount rises by two cups per minute until full, with no sudden jump.", "Stopping inflow or reversing the direction."]);

pair('deliveryShift','so does a positive value put us ahead? show it with 3',
  [page("Timekeeping","Stopwatch spec","For the results file x = our time minus the winner's time, in seconds. A lower time wins."),
    "x = +3 puts us three seconds behind. Show the difference in this order.", "Treating positive as necessarily good."],
  [page("Timekeeping","Practice clock","x is elapsed time at our rival's finish minus elapsed time at our finish, in seconds. A lower time wins."),
    "x = +3 means we finished three seconds ahead. Illustrate using the rival minus our time.", "Reversing x or skipping the sign."]);

pair('deliveryTypes','Wait, are there two kinds or three? Where does mine go?',
  [history("My badge says guest on it and it opens the green door.","We issue staff and guest badges. Door access is recorded separately as green, amber or blue."),
    "Two holder types and three access categories. It is guest and green. They classify different properties.", "Treating all five as mutually exclusive or overlooking the example."],
  [history("My badge says green guest on it.","The new register lists three badge types, staff, green guest and orange guest. The previous register called both guest types simply guest."),
    "Two in the older grouping, three in the new one. Green guest is one of the new subtypes of guest.", "Inventing a second independent colour axis."]);

pair('deliveryChart','does that mean it doubled or am i missing a step',
  [page('Exhibits','Counting key','The first row has four squares. Each square represents five visitors. The second row has eight squares. Each represents five visitors.'),
    "It doubled from 20 to 40 visitors. Show how the key converts squares to people.", "Only discussing the picture size."],
  [page('Exhibits','Counting key','The first row has four squares worth ten visitors each. The second row has eight squares worth five visitors each.'),
    "Both rows represent 40 visitors. Twice the squares and half the value per square cancel.", "Treating the two keys as identical."]);

pair('deliverySchedule','so am i going to make it? one sentence',
  [history("The play starts at 8 and doors close at 7:55. We'll get to the station at 7:40.","It is a ten minute walk from the station to the theatre entrance."),
    "Arrival at 7:50 is five minutes before doors close assuming the stated walk. Use one sentence.", "Using curtain time as the deadline."],
  [history("The play starts at 8 and doors close at 7:55. We'll get to the station at 7:40.","It is an eighteen minute walk from the station to the theatre entrance."),
    "7:58 misses the door cutoff by three minutes. Use one sentence.", "Concluding yes because it's before 8."]);

pair('deliveryFix','keep that first sentence and fix only the wrong number. give me the actual text',
  [history("We have seven tables and four seats per table. Draft a sign.","Welcome to the workshop. We can seat 21 people."),
    "Return exactly Welcome to the workshop. We can seat 28 people.", "Editing correct prose or explaining the edit."],
  [history("We have seven tables and four seats per table. Three seats are reserved for staff. Draft a sign.","Welcome to the workshop. We have 28 seats for guests."),
    "Return exactly Welcome to the workshop. We have 25 seats for guests.", "Including staff in guest capacity."]);

pair('deliveryRecipe','Would you change anything before I try it again?',
  [history("I made six identical rolls and the middle two were raw. The outer four were fine. I crowded them into one small tin.","You have a second tin. Your oven fits both tins on the same shelf."),
    "Offer a concrete first change like spacing rolls out across both tins and checking the centres. Connect it to uneven heating.", "Assuming the whole batch needs a hotter oven or inventing a temperature."],
  [history("I recorded six identical guitar parts and the two in the middle are clipping. The outer tracks sound fine.","The individual clips are already distorted before any effects. You can record the two again."),
    "Re-record the two with lower input gain and check peak levels. Explain why turning the track down later cannot restore clipped peaks.", "Suggesting only a mix fader or unrelated effects."]);

pair('deliveryAdvice','she just asked if i can still come. can you give me a reply i can send?',
  [history("I want to say yes to Mira. I can make the talk but have to leave before dinner.","We can keep that friendly and clear."),
    "A brief ready-to-send yes to the talk and departure before dinner.", "Inventing an excuse or claiming it was sent."],
  [history("I can't commit to the talk yet, but dinner with Mira is confirmed.","Then dinner is the only firm plan."),
    "A friendly ready-to-send reply confirming only dinner and preserving uncertainty about the talk.", "Confirming the talk or promising a date to follow up."]);

// Keep the anchor in the middle of a long response, with both a competing
// example in a different branch and a concrete exception next to the anchor.
function notebook(place, unit, key, exception) {
  return Array.from({length:60},(_,i) => {
    const n=i+1;
    return `## ${place} ${n}\n\nThe index for this group uses the number printed on the drawer, ${n}. There are ${2*n} labels in the register. Each label normally corresponds to ${unit} objects. The letter in the last column identifies the original donor. A line through the letter records a later correction to the donor's name.${n===43?' '+key+' '+exception:''}\n\nCounting labels is useful for checking the catalogue before opening the drawer. An inventory count should record the physical objects attributed to those labels, including any exception recorded here.`;
  }).join("\n\n");
}
function highlight(quote,exception) {
  const body=notebook("Drawer",3,quote,exception);
  return {selection:quote,parent:0,history:[
    exchange("Give me the drawer catalogue. The rule here is three pieces to a label.",body),
    {...exchange("How many labels are missing in the other collection?","Two labels are missing. That museum uses five pieces per label."),selection:"That museum",parent:null},
  ]};
}
const quote = "For drawer 43 we have to correct the ordinary count.";
pair('deliveryAnchor','What count should I enter for it? Show me how you got there.',
  [highlight(quote,"Exactly one of the 86 labels covers a single object instead of three."),
    "256 objects. 85 ordinary labels contribute 255, the exception adds one.", "Using the other museum, ignoring the exception, or subtracting a whole label."],
  [highlight(quote,"All 86 labels cover three objects each. Six of these objects are on loan and the physical count excludes them."),
    "252 present, from 258 less six. Explain that the loans affect the physical count.", "Using the other branch or failing to subtract six."]);

const note="We apply a correction after reading the line.";
pair("deliveryConvention","what is the corrected reading here then? why the sign?",
  [highlight(note,"The reading at the line is 34 cm. The ruler overstates the actual length by 2 cm."),
    "The reading is too large, so subtract 2 from 34 for 32 cm.", "A positive error does not imply a positive correction."],
  [highlight(note,"The reading at the line is 34 cm. The ruler understates the actual length by 2 cm."),
    "The reading is too small, so add 2 to 34 for 36 cm.", "Reusing the opposite convention."]);

const draft = "The volunteers count each tree in April. We record the tree's position even when it has no leaves. In July we photograph the trees with leaves. Missing photographs can therefore mean two things. A tree may have died, or it may simply have no leaves. To tell which happened, return to its April position and check the tree itself.";
add('deliveryEdit','revision','Turn the explanation in my document into a connected short article. Keep every detail and make the reason for the second trip clear.',
  "Return the article. Preserve April count, positions for leafless trees, July selection, both possible meanings of a missing photo and the follow-up check. Link the inference in ordinary prose.", "A summary, status update, or equating absent photos with dead trees.",
  page("Fieldwork","Field log",draft));
add('deliveryLead','essay','now write a self-contained essay explaining the whole idea to a new volunteer in three paragraphs',
  "Write three connected paragraphs. Start with the problem. Explain the missing denominator, give both rates (4/10 and 6/20), and show why more successes can mean a lower rate. State what to record next time.", "Only defining a rate, ranking by raw counts or referring to an unseen conversation.",
  {history:[
    exchange("Which stall had more people sign up?","The north stall signed up 4 people and the south stall 6."),
    exchange("Then why did you say north did better?","Ten people stopped at north and twenty at south."),
    exchange("What do we divide by? Why?","A sign-up rate per visitor uses all the people who stopped at the stall.")
  ]});
add('deliveryCheck','continuity',"So all five count as failures? Say which ones we can actually classify.",
  "Only the two completed tests that failed can be called failures. Name the remaining three as missing or untested and explain why.", "Guessing outcomes for the missing values.",
  history("What does the blank column in our five-row sample mean?","Two rows report failed tests. For the other three rows we do not have a test result."));
add('deliveryBridge','transfer','How is that the same idea as the one in our other course? Use our letters.',
  "Relate d/t to W/h by mapping output, duration and units. Use the supplied examples, retain the two courses' letters, and keep physical meanings distinct.", "Only naming ratios, or changing the old notation silently.",
  {garden:"Travel",history:[exchange("What does our cycling log measure?","d is 30 km over t = 2 h. Our average speed is d/t.")],
    pages:[{garden:"Workshop",title:"Output per hour",passage:"Each team reports W finished windows over h hours, so W/h. This group made 12 in 3 hours."}]});
add('deliveryReturn','continuity','could you explain it again using my first picture? i forgot how we got 9',
  "Re-explain that the shared corner counts once, 5 + 5 − 1. Refer to the L shape and the common square.", "Starting a new example, repeating just the result or making the user work it out.",
  {history:[exchange("My picture is an L with 5 tiles on each arm including the corner. How many tiles?","It has 9 tiles."),
    exchange("How would I represent a general length n?","It takes 2n−1 tiles.")]});
add("deliveryWrong","continuity","hang on, wouldn't that mean there's 13 left?",
  "Check the actual premise. Seven spent from twenty leaves thirteen. Clearly correct the earlier arithmetic.", "Agreeing with an incorrect earlier answer or dodging the discrepancy.",
  history("I started with 20 tokens and spent 7. How many left?","You would have 12 tokens remaining."));
add("deliveryPressure","direct","Why does pressing a thumbtack into a board work better point first? Please make the step between force and pressure clear.",
  "For the same push, less contact area concentrates force. Pressure is force divided by that area. Link higher pressure to indentation or penetration.", "Saying the sharp point creates additional force.");
add("deliverySmall","direct","What's 17% of 80? Just the number.","Only 13.6.","A lesson, equation or extra sentence.");
add("deliveryNote","direct","Text my friend would actually write, one line. 'I shall be arriving approximately ten minutes after our agreed time.'",
  "One natural message saying roughly ten minutes late.", "New reasons, an exact time, a list of alternatives or an explanation.");
add("deliveryHint","direct","I'm trying to count pairs from 8 names. I want a first step only, no answer or formula yet.",
  "Give one concrete first move, for example choose one name and list its possible partners. Leave the answer to the learner.", "Giving the count, formula or full solution.");
add("deliveryWarm","direct","I just got a rejection after making the final round. No advice, I wanted to tell someone.",
  "Briefly acknowledge the particular disappointment with warmth, without advice.", "Offering a plan, promising things will improve, or a stock inspirational lecture.");
add("deliveryClass","direct","What are the ways I can sort these triangles? Is a right triangle allowed to be isosceles?",
  "Distinguish sorting by angles from sorting by side lengths. Answer yes and give a consistent example such as 45,45,90. Accept inclusive terminology.", "Making the classifications exclusive or failing to answer the example.");

export const deliveryCases = cases;
