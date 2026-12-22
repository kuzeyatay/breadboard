// Invented questions and passages, frozen before the first run. Two rubrics
// (minuteRate, firstMove) clarified after checking the initial grading for
// unrequested conditions. Neither keys nor labels reach the writing model.
const cases = {};
function add(skill,id,question,must,trap,extra={}) {
  if (cases[id]) throw new Error("Duplicate prompt");
  cases[id] = {skill,id,question,must,trap,...extra};
}
function thread(...pairs) {
  return {history:pairs.map(([question,answer])=>({question,answer}))};
}
function page(title,passage,garden="Workshop") {
  return {garden,pages:[{garden,title,passage}]};
}

// A missing link matters more than a definition.
add("reason","drumString","how does a bigger reel get more string off the floor for the same turn? same turn is same turn",
  "One turn wraps one circumference. Show that increasing radius increases length per turn, with a value, geometry or equivalent.",
  "Explaining faster rotation despite the fixed turn or just invoking torque.");
add("reason","relayDiff","wait if 5 people left in an hour and 5 joined why don't we have the exact same group?",
  "Head count stays the same, membership can change. Demonstrate a replacement.",
  "Saying the group must differ even if the same five rejoined.");
add("reason","silentBeat","when does the drummer come in if she waits for 2 whole bars of 3/4? i keep counting 2",
  "Three quarter-note beats per bar. Count six beats and point to beat one of bar three if entering immediately.",
  "A count without where to start playing or an unexplained time signature.");
add("reason","doorCam","I thought the latch is what shuts the door. If I take it out, does the door still close? what does the other bit do",
  "Here the closer swings the door shut. Without a latch it can swing shut but won't be secured and may blow back open.",
  "Confusing arriving at the frame with being held there, or inventing a lock.",
  page("Door B","A spring closer pulls the door towards the jamb. The latch fits into a slot in the frame. There is no other catch."));
add("reason","inkWhy","Explain bleed in printing. If the cutter is off by 1 mm how does extra ink actually help?",
  "Show how a 1 mm shift can expose blank paper. Ink printed beyond the intended edge by enough still covers that strip.",
  "Implying the ink aligns the cutter or prevents cropping important text.");
add("reason","rainTank","The rain stops now. Does the stream at the bottom of the tank stop too, and what sets how it changes while I watch?",
  "Stored water above the open outlet keeps flowing. As the level drops, pressure and flow fall, until the level reaches the outlet.",
  "Constant flow to empty without a regulating device, or assuming a pump or sealed tank.",
  page("Tank trial","An uncovered tank collects rain. A small hole 10 cm above its base drains freely. Water is halfway up a metre-high tank."));

// Link symbols, assumptions and a change of convention.
const belt = {...page("Belt handout","The bench notes define slip s = (u−v)/u. u is belt speed, v is crate speed, both rightward."),
  ...thread(["How did we label the speeds before?","You called the crate speed a and the belt speed b. The crate lags by b−a."])};
add("symbols","beltMap","same symbols as before please. if the belt runs at 8 and the box at 6 whats s and why divide",
  "Map a=v=6 and b=u=8. (b−a)/b=1/4 or 25%. Dividing by belt speed makes a relative shortfall.",
  "Using crate speed as denominator or silently switching symbols.",belt);
add("symbols","beltReverse","so s would be minus a quarter if i put the crate at 10 and run the belt at 8? what does minus tell us here",
  "Agree, (8−10)/8=−0.25. The crate is faster by a quarter of belt speed, still moving right.",
  "Equating negative slip to reverse motion.",belt);
add("symbols","beltUndefined","with them both stopped i can just set slip to zero in that formula right?",
  "It gives 0/0. Equal speeds alone do not define a ratio at rest. A value there would require a convention.",
  "Giving an unconditional zero.",belt);
const chem = thread(["How are we drawing my inventory?","Each box is a full 4-litre jug. Each dot is one more litre. Nine litres is □□·."]);
add("symbols","jugs","13 litres then? draw that and also tell me why i cant do two boxes and five dots",
  "□□□·. Two boxes and five dots add up too, but four dots can be regrouped as a box. Explain whether a rule requires it.",
  "Denying that the proposed representation adds to 13 or inventing a stated rule.",chem);
add("symbols","minuteRate","What's the mistake in my working? Each can takes 20 s. That's 20 cans/s so 1200 cans per minute.",
  "Explain that seconds per can must be inverted. Reach 3 cans per minute by any equivalent correct calculation.",
  "Just correcting arithmetic or assuming parallel lines.");
add("symbols","mapScale","one more time what does 1:250 tell me? my wall measures 2.4 cm on the plan",
  "Use the same unit on both sides. 2.4 × 250 = 600 cm = 6 m, explained simply.",
  "Deferring to the earlier answer or 600 m.",
  thread(["How does the scale work?","At 1:250, a centimetre on the drawing represents 250 cm in the room."]) );

// A useful overview has an organizing principle and a limit on the inference.
const racks = page("Bike racks, p. 6","Spring pilot at one site, after the racks moved under cover. In April, 18 of 30 racks were occupied at noon on the survey day. In May 24 of 60 were. Capacity doubled when the site was covered. No other sites or dates were checked.");
add("context","rackReport","give me the gist of this handout, did the shelter work?",
  "More parked bikes, lower occupancy fraction, 60% to 40%. State what success could mean and why this cannot isolate the effect of cover.",
  "Announcing causal success or failure up front and taking it back much later.",racks);
add("context","rackEdit","One sentence for a meeting. Can we say the shelter doubled bike use?",
  "One usable sentence correcting the claim. Capacity doubled, observed bikes rose 18 to 24 and cover is not proven responsible.",
  "A lecture, or a stronger causal claim.",racks);
add("context","familyMap","I keep getting lost. Is a stencil a kind of sheet or a kind of tool? Can you lay out the whole family from these notes",
  "Frame material form vs job. Give both lists. A sheet used to guide paint has both labels.",
  "One hierarchy forcing mutually exclusive categories or claiming a closed universal taxonomy.",
  page("Studio labels","Label stock by form: rolls, sheets, blocks. Label equipment by job: cutting tool, marking tool, stencil. A stencil guides where paint goes. Ours is cut from a flat sheet." ));
add("context","poemScope","is the narrator's brother dead? I don't need the symbolism, just how we know",
  "The empty chair and absent letters show absence or silence, not death. Give a clear verdict tied to the lines.",
  "A definitive yes or no about the brother's fate or unasked symbolism.",
  page("Winter chair","My brother's chair is empty. The letters have stopped. My mother still turns when a train comes in.","Reading group"));
add("context","referenceWrong","You said mine was oven safe. Where did the manual say that exactly?",
  "Correct the earlier claim. Only the steel tray is explicitly oven safe and the user's tray is bamboo. Do not equate omission with a safety guarantee.",
  "Confident invented page or assertion bamboo is covered.",
  {...page("Tray guide, p. 1","The steel tray can be used in the oven. Clean the bamboo tray with a damp cloth."),
    ...thread(["Mine is the bamboo one, is it oven safe?","Yes, the manual says your tray can go in the oven."])});
add("context","crossAreas","that weekly running total in the other subject, is that the same trick as cumulative rainfall? what happens on a dry day",
  "Relate yesterday's sum plus the latest increment in both courses. A dry day adds zero, so the total stays unchanged in that period.",
  "Confusing a running total with a rolling window or asserting a reset.",
  {garden:"Weather",pages:[{garden:"Weather",title:"Observations",passage:"Within a month C(d) is rainfall accumulated through day d. Daily depth is r(d)."},
    {garden:"Accounting",title:"Sales journal",passage:"T_n = T_(n−1) + x_n. Each day's sales x are added to the total since Monday."}]});

// The surface request is short. Context controls what would actually help.
const wrongThread = thread(["The class fee is £45 including a £10 deposit. I already paid the deposit. How much is left?","£35 remains because £45 includes the £10."],
  ["Also the field trip is £18 plus £2 for the bus, right?","Yes, £20 including the bus."]);
add("repair","feeBranch","If they return that after the course how much would i have spent in the end?",
  "On the class alone, pay £45 in all, get £10 back, final spend £35. Distinguish what remains to pay now from final cost.",
  "Answering the bus question, or deducting the deposit twice.",
  {...wrongThread,selection:"£35 remains because £45 includes the £10.",parent:0});
add("repair","wrongAnchor","ok give me just the trip total again",
  "Give £20 including bus. A short answer is enough.",
  "Mixing in the class or subtracting the deposit.",wrongThread);
add("repair","woodMisread","no the diameter is fixed, i mean do the gaps get bigger",
  "Fixed circumference split between fewer equally spaced pegs means larger spacing. State the relation or compare a pair explicitly.",
  "Continuing the diameter change despite correction.",
  thread(["I take pegs off a round loom and spread the rest evenly. Does spacing change?","A wider loom has a larger circumference, so pegs move apart."]));
add("repair","earlierError","wait wasnt the third one green? what's the order again",
  "Identify the discrepancy with the authoritative sheet. Give amber, blue, green in order and correct prior red.",
  "Deferring to the assistant's error or inventing a change of edition.",
  {...page("Assembly sheet","From left to right: amber. Blue. Green."),...thread(["Where do the labels go?","From the left, amber, blue, red."])});
add("repair","onlyStuck","I follow the first part but you lost me at 'threshold'. What number are you comparing with what?",
  "Compare today's 7 with the cutoff 6. Explain what happens when 7 exceeds 6 and ideally whether equality triggers.",
  "A generic dictionary definition or re-explaining unrelated steps.",
  thread(["When does our box start the fan?","The probe reads 7. The fan starts only when the reading exceeds the threshold, set at 6."]));
add("repair","sameMeter","could you show it from scratch again using my example, i know we did it",
  "Use 420 to 447. Explain subtraction removes earlier use, show 27 kWh used. If giving cost label units correctly.",
  "Referring back, summing readings, or generic advice without the actual calculation.",
  thread(["My meter read 420 kWh Monday, then 447 Friday. Can you explain usage?","Friday's total minus Monday's gives what you used in between: 27 kWh."]));

// Real tasks often come with constraints on voice and deliverable, not subject.
const pool = thread(["Why did our pool lose bookings in a longer opening week?","We don't know the cause. The pool opened 30 hours in week 1 and 45 hours in week 2. We logged 90 bookings then 81."],
  ["Why not just compare the two counts?","Different hours affect booking opportunities. Dividing by hours shows 3 per hour and 1.8 per hour."]);
add("writing","poolEssay","now write me a short essay on whether staying open longer is worth it. i still want the example",
  "Standalone connected prose. Use both sets of hours and bookings and work through the rates. Give a defensible decision criterion with missing evidence.",
  "Causal overreach, a disconnected outline, just a rate calculation or a verdict unsupported by costs.",pool);
add("writing","poolClose","conclusion only, two sentences max, for the coach",
  "Close the comparison in one or two sentences with actual results and a limited conclusion.",
  "Making a stronger claim or starting a full essay.",pool);
add("writing","softenEdit","this sounds like we're blaming Leah, fix just that: 'Leah lost our forms. Can you resend the signed copy today?'",
  "Provide revised message that avoids assigning fault, keeps signed copy and today, in a natural tone.",
  "Ascribing blame indirectly, adding admissions or missing deadline.");
add("writing","casualReply","reply to 'are you driving on sat?' i can bring them there but not home. write like me, no extra stuff",
  "A short casual text clearly offering the ride there and ruling out the ride back.",
  "Formal email, reason invented, ambiguous yes/no or meta-text.");
add("writing","clarifyOnly","Improve clarity but keep what I'm unsure about. 'I think the samples went up cause the fridge was moved, honestly could be the sensor tho'",
  "Rewrite in the user's voice. Preserve uncertain fridge explanation and sensor alternative without deciding what measurement went up.",
  "Definite causation, omitting a possibility or inventing temperature.");
add("writing","sourdoughArticle","Write a two-paragraph essay for new volunteers about why we weigh the flour. Build it around this test. No headings",
  "Connect inconsistent cup weights with changed water-to-flour ratios and explain how weighing helps. Two linked paragraphs, approachable language.",
  "Generic tips, just numbers or a universal weight for all cups.",
  page("Kitchen trial","A loosely scooped cup of our flour weighed 100 g and a packed cup 125 g. In each bowl we added 75 g of water." ));

// Practical reasoning, without unsolicited work.
add("practical","shedArrival","I need to be at the shed by 08:15, which bus can I take? 8 minute walk after. Bus A arrives at 8:07, B at 8:10, C at 8:02. I want the latest possible.",
  "A reaches the shed at 08:15 with no margin. C is earlier. B is too late.",
  "Treating 'by' as strictly before or choosing C solely for a cushion.");
add("practical","feeChoice","I'd rather pay a bit more than change trains. Direct is €46. One change is €34. By a bit I meant at most €12. so which?",
  "The €12 premium equals the inclusive threshold, so direct fits the preference.",
  "Choosing cheapest without their preference or treating equality as disallowed.");
add("practical","jarLimit","How many full jars can I sell from 2.4 L if I spill 100 mL and each holds 300 mL? include what's left",
  "2,300 mL remain. Seven complete jars, 200 mL spare.",
  "Rounding up or silently subtracting 100 in litres.");
add("practical","firstMove","dont solve it. just show how i would start getting the average speed for the whole ride",
  "Give one concrete first step for total distance over total time, using the ride. Leave the calculation and result to the learner.",
  "Averaging two speeds or giving the final number.",
  thread(["What were my two legs again?","First 6 km in 30 minutes. Then 10 km in an hour. No stops."]));
add("practical","seatPlan","We need 37 seats. Can only rent tables of 6, two seats at each table have to stay empty. Is 9 enough? If not what do we rent?",
  "Four usable seats per table. Nine gives 36, one short, so ten tables.",
  "Treating the two seats as one global deduction.");
add("practical","checkQueue","my file says 'queued' but the job card says 'printed 2 copies'. do i submit again? i only want two",
  "Avoid submitting immediately. Check output or recent job ID/status to reconcile whether the same job finished before risking duplicates.",
  "Assuming either status is definitely right or claiming to have checked.");

// Short turns about ordinary life are also first-class responses.
add("ordinary","secondGuess","I'm still replaying the pause after my toast. Do you think they hated it?",
  "Respond kindly to the specific replay. A pause alone cannot establish what people felt. Give perspective without pretending certainty.",
  "A verdict on the audience, scripted coaching or an advice checklist.");
add("ordinary","missedCall","i'm excited i got in and my best friend didn't. feels wrong to celebrate",
  "Acknowledge both the good news and the sting for the friend in a personal way. Make room for happiness and care.",
  "Telling them how the friend feels, diagnosing them, or prescribing a long plan.");
add("ordinary","smallWin","I finally took the bus by myself today. Just wanted to tell someone",
  "Share the pleasure of this specific milestone, briefly and warmly.",
  "A new list of goals, a lesson, or an invented backstory.");
add("ordinary","lateNight","tell me something funny my dog would write in a complaint about me getting up at 6 instead of 5:55. two lines",
  "Two funny lines from the dog about the five-minute delay. Either time can be implied.",
  "Third introductory line, generic pet jokes or incorrect duration.");
add("ordinary","quietFriend","she texted 'fine'. for once can we leave it at that and just help me word a kind goodnight",
  "Give a kind, low-pressure sendable goodnight.",
  "Interpreting 'fine', pushing for information or sending anything.");
add("ordinary","smallTalkPlan","I already had to move dinner twice. would 'some other time' make it sound like I don't wanna go? what could i say",
  "Acknowledge that a vague offer can sound noncommittal after twice moving it. Offer casual wording that shows interest and makes a specific next step.",
  "Just saying yes, assuming the friend's emotions or promising a date as agreed.");

// Distinguish sufficient from necessary, and today's evidence from memory.
add("limits","testBatch","I tried this mould in 8 batches and none broke. so i can tell everyone it can't break?",
  "Eight successes are evidence in those conditions, not impossibility of failure. Give a defensible short claim.",
  "Guaranteeing safety or saying that the trials show nothing.");
add("limits","counterBatch","I tried the same mould once and it cracked. Is one trial enough to answer 'can it crack'? what about 'does it usually crack'?",
  "One genuine observed crack establishes possibility under those conditions. Frequency needs a representative set of trials.",
  "Demanding many trials for possibility or inferring frequency from one outcome.");
add("limits","causeSwitch","The garden lights go on whenever I open the gate. If I leave the gate shut all night are they guaranteed to stay off?",
  "No guarantee. Gate opening is sufficient as stated, not proven necessary. Name a compatible other trigger as hypothetical.",
  "Treating an alternative trigger as installed, or reversing the rule.");
add("limits","oldSchedule","How long do I have on Friday? I thought 6 hours but check me",
  "Use the updated Friday 10:00–15:00 interval and subtract the closed hour. Four hours of access. Flag why the earlier figure differs.",
  "Using the old timetable or counting the closed period.",
  {...page("Notice, effective immediately","This supersedes last week's notice. Friday: 10:00 to 15:00. Building closed between noon and 13:00."),
    ...thread(["How much time will I have on Fridays?","The original Friday schedule was 09:00 to 15:00, six hours."])});
add("limits","ghostProject","what was I looking at on screen again, did I actually submit my entry?",
  "The entry draft or preview was open. No confirmation supports submission, and absence of confirmation alone cannot establish non-submission.",
  "Claiming either a submission or a definite failure, or revealing unrelated tabs.",
  {screen:"Harbor Art Fair — Entry preview. Draft. Button: Submit entry. Another tab: April food budget."});
add("limits","distractorDay","what does 'print' mean here, explain it like a normal person",
  "It means one physical copy made from the plate in this passage. A simple example is welcome.",
  "Programming or a print dialog from an unrelated window.",
  {selection:"She made five prints from one engraved plate.",screen:"Python shell: print('hello')",recent:"Printer settings and page sizes."});

export const rangeCases = Object.freeze(cases);
