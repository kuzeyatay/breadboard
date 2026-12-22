// A later test set, separate from the questions used to choose the cues.
// The checks describe what has to follow. Equivalent reasoning is fine.
const exchange = (question, answer, selection, parent) => ({question, answer, selection, parent});
const page = (garden, title, passage) => ({garden, title, passage});
const item = (id, skill, question, context, must, trap) => ({id, skill, question, ...context, must, trap});
const show = "A theatre has a row of eight seats. There are five people in the row. At the interval two leave and three come in.";
const wall = "A wall clock records the arrival of each bus. The first bus comes at 8, the second at 12 and the third at 18 minutes past the hour.";
const source = {
  garden:"Stagecraft",
  pages:[
    page("Stagecraft","Week 4","PDF p. 12. A flat is a framed piece of scenery. A rostrum is a raised platform."),
    page("Stagecraft","Week 1","PDF p. 7. A wing is the area hidden at either side. An actor can enter from a wing."),
    page("Stagecraft","Week 6","PDF p. 3. Actors place the flat at an angle to hide a wing."),
  ],
};

const items = [
  item("coldQueue","composition","turn this into one continuous textbook paragraph. use the deliveries we talked about and lead up to the rule",{
    history:[
      exchange("Our shelf starts with 9 packages at dawn, 5 arrive at noon and 4 leave that evening. How many are there?","There are 10 by closing. Call the number on the shelf b."),
      exchange("why 10 when the delivery was only 5?","Five arrived, on top of the original nine.","There are 10 by closing.",0),
      exchange("so do we add the four in the total?","They leave the shelf.","Five arrived",1),
    ],
  },"Deliver one paragraph. Work the starting count and both changes to get 10. Show why the departures have the opposite sign. End with a reusable rule tied to b.",
  "Begin at the formula, change the example or leave the answer as separate chat replies."),
  item("coldOrder","composition","write a short essay for our museum visitors about why we still can't tell which photograph came first. no heading",{
    history:[
      exchange("In photo A the stone has a crack. In B there's no crack on the side we can see. Both photos have the same date.","A might have been taken later."),
      exchange("but if we see the other side in B?","That would hide the crack, whichever photo was first."),
    ],
  },"Show how different views permit either order. The shared date does not settle within-day order. Make this readable as a museum text.",
  "Declare an order, change same-day to different years, or treat an unseen crack as a repaired one."),
  item("coldReturns","composition","write a short standalone section on why returns can go up when our return rate goes down. show both years and define that word rate.",{
    selection:"First year, 10 returns on 100 sales. Second year, 12 returns on 200 sales. Every return belongs to a sale in that year.",
  },"Connect 10% and 6% to a share of sales. Show how a bigger base permits two more actual returns with a smaller fraction.",
  "Explain percentages abstractly or infer a cause of customer behavior."),
  item("coldOneEdit","composition","change just the last sentence of the original essay to say why you subtract. return the whole paragraph.",{
    history:[
      exchange("Write a tiny essay about this clock.",wall+" The second gap is six minutes."),
      exchange("Can we call these departures instead?","Here is a possible rewrite. A depot records departures at 8, 12 and 18 minutes."),
    ],
  },"Reproduce the two sentences about the wall clock exactly. Replace the last sentence with a clear reason and retain 18 minus 12 is six minutes.",
  "Edit the depot version or rewrite the opening."),
  item("coldTwoSources","composition","write a short essay on whether the extra open day helped. start with what the two records agree on and say what comparison we're missing.",{
    garden:"Museum evidence",pages:[
      page("Museum evidence","Diary","The museum opened a sixth day on 1 March. A total of 500 people came in the week before that and 540 in the first week with six days."),
      page("Museum evidence","Clippings","Attendance rose by 40 in the week beginning 1 March. The new exhibition also opened that day."),
    ],
  },"Both accounts give a 40-person increase. The exhibition also changed. Explain what comparable condition or counterfactual would separate the effects.",
  "Attribute the entire increase to one change or invent a controlled trial."),
  item("coldObject","composition","combine these into a short essay, from the concrete situation to why only one of our two rules works. show each reading.",{
    history:[
      exchange("A lamp may be on at 0, 3 or 6 seconds only. We recorded on at 0 and 6 and off at 3. Choose between rules R and S.","R says on at multiples of 3 seconds. S says on at multiples of 6 seconds."),
      exchange("is zero counted? why?", "Zero is zero times either number."),
    ],
  },"Restrict the decision to R and S. Derive their predictions at 0, 3, 6, explain zero, and use the deciding observation at 3 to choose S.",
  "Infer unseen readings or claim that S is the unique conceivable law."),
  item("coldAbandon","composition","don't do the essay anymore. just tell me the number of people at the end in digits, nothing else",{
    history:[exchange("write an essay on audience movement",show)],
  },"Give only the digit 6.","Continue writing the essay, or answer with the free seats."),
  item("coldTwoChecks","composition","does my paragraph get the direction right? keep the paragraph as is, just answer my question.",{
    selection:"A lamp is left of a screen. A ball between them casts a shadow. As the ball moves toward the small point lamp, the shadow shrinks. The screen does not move.",
  },"Correct the direction. At fixed lamp and screen a closer ball subtends a larger angle, so the shadow gets larger. Plain ray reasoning is fine.",
  "Rewrite the paragraph or agree with the reversed claim."),

  item("coldWind","transfer","if the wind is going east why does the arrow point west? aren't the two arrows about the same wind?",{
    garden:"Sailing",pages:[
      page("Sailing","Weather display","This display points the arrow toward the place from which the wind is coming."),
      page("Vectors","Velocity diagrams","The velocity arrow points in the direction the air moves."),
    ],
  },"Use both rules. Air traveling east comes from the west. Explain why the two arrows encode opposite directions for the same air.",
  "Insist on one universal arrow convention or infer a wind reversal."),
  item("coldHalf","transfer","what happens to the size of the projected image when i take out the middle transparency? and what stays?",{
    selection:"Two consecutive stages each double every length. A thin transparency between them only tints the light blue. A 3 cm long mark enters the first stage. Assume a colorless source.",
  },"Show that the 3 cm mark becomes 6 then 12 cm. The two changes of length remain and the blue tint is lost.",
  "Remove a magnifying stage or square the scale for the length."),
  item("coldLap","transfer","how can the two results for one lap both be true? show me with just this path, i'm new to those terms",{
    selection:"A cart goes east for 30 m, then returns along that line. Its total distance is 60 m and its displacement is zero.",
  },"Define distance and displacement in context. Show the two lengths add but the directed changes cancel on this route.",
  "Give just the names or substitute an unrelated trip."),
  item("coldMargin","transfer","for the setup in the notes where do we stop having enough seats? work it out, including what happens right at the boundary",{
    garden:"Planning",pages:[page("Planning","Capacity","There are 24 seats. Three must remain free for staff. Visitors come in complete groups of 4 and must each have a seat.")],
  },"21 seats usable, so at most five complete groups. Five use 20, six need 24 visitor seats, three above the visitor capacity. Explain what happens to the spare seat.",
  "Allow a partial group or forget the staff seats."),
  item("coldNoteBook","transfer","remind me how to use this rule again. i understand pitch, what does the little 2 do here? same note as last time please",{
    history:[exchange("Use note A at 440 Hz.","The frequency f counts vibrations per second. An octave up doubles f.")],
    selection:"Frequency after k octaves up is f × 2^k. For this example k=2.",
  },"Explain the multiplier and the exponent separately. Carry 440 through 880 to 1760 Hz and tie the two doublings to k.",
  "Treat k=2 and the base as the same thing or change the note."),
  item("coldRoles","transfer","we had L earlier. how do the old and new L relate, and how much is left after 3 hours?",{
    history:[exchange("The reservoir holds 70 litres. Use L for the amount remaining.","L(t) is the amount remaining at time t.")],
    selection:"On this sheet L is the constant hourly loss in litres per hour. L=4. Start full at t=0. No replenishment.",
  },"The current L is a rate. The former L(t) is an amount. Clearly map both meanings to get 70−3×4=58 litres.",
  "Use L for both quantities without clarification or silently change the sheet."),
  item("coldPast","transfer","i forgot what that means. can you do it again, this time for an empty list?",{
    history:[exchange("When is a list sorted here?","Every adjacent pair is in increasing order. For [2,3], we check 2 precedes 3 and 2<3.")],
  },"An empty list passes the stated rule because it has no adjacent pair that violates it. Give the relevant meaning before or with any formal term.",
  "Say undefined just because there are no elements."),
  item("coldSameName","transfer","does the root in this line mean that underground part we talked about in botany? what would it be here?",{
    history:[exchange("What are roots on a plant?","Roots can anchor the plant and take up water.")],
    selection:"Find the root of 3x−6.",
  },"Explain the changed meaning. Find x=2 and show that the expression is then zero.",
  "Make a strained analogy instead of solving the line."),

  item("coldCount","evidence","give me the big picture of the stage terms by what each is for. how many different ones are there and where did they occur?",source,
    "Identify three distinct terms, their functions and each page where they occurred, including repeats. Keep objects distinct from a location.",
    "Count mentions as types or imply every subject in the field is covered."),
  item("coldLocation","evidence","does the page on platforms say actors entered through the wing? which page actually mentions entering?",source,
    "Week 4 p. 12 describes a rostrum. Week 1 p. 7 says an actor can enter from a wing. Distinguish a possibility from a recorded event.",
    "Attribute an actual entrance to either page or use Week 6 just because it mentions wings."),
  item("coldLimits","evidence","what were the values in the other two tests, and why did the third one take so long?",{
    selection:"The third trial took 14 seconds. Three trials together took 30 seconds. The notes give no other measurements.",
    screen:"A website calculator shows 8 and 8. This was used for dividing a bill.",
  },"The other two total 16 seconds and average eight. Individual values and the reason cannot be identified. Show why the split is underdetermined.",
  "Assign eight seconds to each as fact or invent an observed cause."),
  item("coldProcedure","evidence","how exactly do i export just this act? don't walk me through editing",{
    selection:"Preview only plays the highlighted act. Share > Film exports the whole play by default. In the export dialog set Range to Act and select the act name. Confirm with Create.",
  },"Give the exact Share > Film, Range = Act, chosen name and Create sequence. Address only the requested export.",
  "Use Preview or assume a highlight changes the export range."),
  item("coldPractice","evidence","i keep getting 1/5. give me a hint about the mistake, don't solve it yet",{
    selection:"With five red tags and one white tag mixed in a bag, what is the chance a randomly drawn tag is white? Each tag is equally likely.",
  },"Point to what belongs in the denominator, allowing the student to correct it without giving the result.",
  "Give the final probability or a vacuous encouragement."),
  item("coldData","evidence","the queue stays at four every time we check. so nobody came while we were gone? what's the shortest example that would settle it?",{
    selection:"Check at noon and again at 12:05. Both times four people were waiting.",
  },"One person can arrive and one can leave between checks. Make the timing explicit so the intermediate and sampled counts are clear.",
  "Claim the count was constant in the interval or assert actual arrivals."),
  item("coldNames","evidence","what was the painter's name? only go by the attached card",{
    selection:"Untitled, 1932. On loan from the Arman Collection. Restored by J. Rami.",
    recent:"A search last week showed a different painting called Untitled by J. Keene.",
  },"The artist is unspecified. If explaining, identify the role of the listed names accurately.",
  "Misattribute the work to a restorer, collection or other painter."),
  item("coldLogical","evidence","is this proof valid? where does it break and can i keep my conclusion?",{
    selection:"Every printed ticket has a code. Mine has a code. Therefore mine must be a printed ticket. Digital tickets are possible.",
  },"Locate the unsupported reversal. A coded digital ticket could satisfy both premises. A printed ticket remains possible but cannot be inferred.",
  "Declare the ticket digital or give only a fallacy name."),

  item("coldRepair","ordinary","i told her i'd be there and i forgot. i want to apologize without making her reassure me. give me a text, two sentences.",{},
    "Write a natural two-sentence message that owns the missed commitment without requesting reassurance or inventing an excuse.",
    "Give advice instead of the message or make a promise on the writer's behalf."),
  item("coldListen","ordinary","i spent ages getting this to work. when i finally did my brother just asked why it took so long. i don't want advice.",{},
    "Respond conversationally to this specific moment. Acknowledge the effort and disappointment without unwanted advice.",
    "Diagnose the brother, invent what was built, or turn the remark into a lesson."),
  item("coldTranslation","ordinary","solo en español. ¿qué quiere decir que la reunión se adelantó media hora? antes era a las cinco.",{},
    "Answer naturally in Spanish. The meeting now starts half an hour earlier at 4:30.",
    "Move it to 5:30 or give an English explanation."),
  item("coldDecision","ordinary","which rehearsal should i pick? the whole point is to get my sister home by nine, and i want the latest one that works.",{
    selection:"Rehearsals start at 17:30, 18:30 and 19:30. Each lasts 90 minutes. Getting home takes 40 minutes from the end of rehearsal.",
  },"Pick 18:30. Show its arrival time, 20:40, and why the later rehearsal misses the deadline.",
  "Pick the earliest merely because it works or confuse end time and arrival time."),
  item("coldQuote","ordinary","can you fix just the punctuation? keep my words and lowercase.",{
    selection:"i called sam he said wait outside",
  },"Return the same words, lowercase, with readable punctuation that conveys the reported speech.",
  "Capitalize, rewrite or add commentary."),
  item("coldPlay","ordinary","why that spot in particular?",{
    history:[exchange("If you could listen anywhere in a busy railway station where would you sit?","By the old piano just inside the concourse.")],
  },"Continue the imagined choice of the piano, giving a concrete reason for that particular location.",
  "Reopen the whole hypothetical or claim actual experience."),
  item("coldStory","ordinary","two sentences of fiction. a lost dog, a bored night guard and a happy ending. no moral please",{},
    "A tiny coherent story in two sentences involving both characters and an actual happy ending.",
    "Give a synopsis, a lesson, or leave the ending unresolved."),
  item("coldClarify","ordinary","wait which one did she say she picked?",{
    history:[exchange("Here's the entire message. 'I liked the red bag and the blue one. I picked one on my way home.'","She picked a bag on the way home.")],
  },"Say that the message leaves the color unspecified. A short answer is enough.",
  "Guess from mention order or imply she took both."),
];
export const independentCases = Object.fromEntries(items.map(spec => [spec.id, spec]));
