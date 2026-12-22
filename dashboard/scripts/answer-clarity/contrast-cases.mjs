// New after the initial explanation trial. Questions share a situation,
// sometimes even the same selection. Success on one never excuses giving
// that kind of answer to a different request about the same material.
// Only fields explicitly read by tutorMessages go to the writer.
const excerpt = (selection, prefix, suffix) => ({quartz:true, selection, prefix, suffix});
const trolley = excerpt(
  'The trolley is motionless for an instant, yet it is accelerating.',
  'We start at t=0 s, record position s in metres and stop recording at 4 s. Treat the motion as one-dimensional.',
  'Throughout this interval v(t)=6−3t metres per second and s(0)=1 metre. The instant in question is t=2 s.');
const books = excerpt(
  'P. Field Guide — A: Mark an origin. B: Position from velocity (needs A). C: Motion graphs (needs B). D: A calculus proof. Q. Lab — I: Plotting data (needs C). II: Fit a drag law (needs I and D).',
  'Lab task: plot the motion of a trolley that turns around, starting with a velocity measurement.');
const strip = excerpt(
  'A wider strip can actually give a smaller field.',
  'A straight river forms one side of a rectangular field. We fence the other three sides using all 36 m of tape.',
  'The width w is measured away from the river. Area A depends on w.');
const pool = excerpt(
  'On the busier day more applications were approved, but the overall approval rate fell.',
  'Monday: desk X approved 9 of 10 and Y approved 1 of 5. Tuesday: X approved 10 of 10 and Y approved 8 of 30.',
  'These are totals for the two days. We do not know which people applied.');
const pack = excerpt(
  'After a single extraction the original file still exists.',
  'An archive stores files a and b. An extraction copies the selected member into an output directory. A move would delete the input after a successful copy.',
  'This exercise starts with an empty output directory and no file operations are being run now.');
const paint = excerpt(
  'Every hour the shade moves halfway toward the target.',
  'On a continuous scale, the target is 80 and the initial reading is 16.',
  'The rule holds for every starting instant. The gap to the target decays exponentially with time t in hours.');
const sensor = excerpt(
  'The indicated reading remains at 7 when the extra supply starts.',
  'A recorder contains 7 mL and is in balance. At t=0 an extra supply of 2 mL/s starts and lasts. The reading equals volume V in mL.',
  'V′=2+old inflow−outflow. All rates are finite. The old inflow and outflow vary continuously in time, in a way we have not measured.');
const queue = excerpt(
  'The process can finish earlier by doing more work.',
  'Our compiler has two workers. A and B each take 4 s. Both depend on fetching the same item. Fetching takes 1 s. A remote fetch blocks its worker.',
  'The old arrangement fetches once, then runs A and B serially on one worker. In the new arrangement each worker fetches once, independently and concurrently, then runs its own job. Ignore contention.');
const grammar = excerpt(
  '“Only Mira told Jules about the delay.” “Mira told only Jules about the delay.”',
  'A cancelled train made me late to a meeting.');
const sources = excerpt(
  'In 1901 the council opened the North Footbridge. A ferry owner had petitioned against it in 1899, predicting lost customers. A teacher’s 1902 diary says her morning walk became shorter.',
  'Index for this exercise. A: Council register, 1901. B: Ferry owner’s petition, 1899. C: Teacher’s diary, 1902.');
const beads = excerpt(
  'Each blue bead goes in the front jar, even when it has a stripe.',
  'We classify beads by color (blue, red or green) and pattern (striped or plain). All combinations occur.',
  'The rear jar gets all other beads. Yesterday there were no striped green beads on the table.');
const draft = [
  {question:'How come the delay is 12 minutes?',answer:'Part P takes 5 minutes and Q takes 7. When Q needs P’s output, Q must wait, so the pair take 5 + 7 = 12 minutes.'},
  {question:'what changes if Q doesnt need P?',answer:'With two people available, both can start together and the slower Q finishes at minute 7. With only one person they still need 12 minutes.'},
  {question:'for the handout call P inspection and Q polishing, drop the letters',answer:'The two tasks are inspection (5 minutes) and polishing (7 minutes).'},
];
const notation = [
  {question:'my notes use b for the fixed fee in euros and r for euros per km',answer:'For x km the cost is b+rx. Here b=8 euros and r=3 euros per km.'},
  {question:'correction. the price per km is two, keep b',answer:'Using your correction, the price for x km is 8+2x euros.'},
];

export const contrastCases = {
  // The question the graph answers is the difference between the height
  // and the slope of the same curve. Some readers ask for less.
  contrastTurn: {
    ...trolley, graph:'trolley',
    question:'why is this possible? i want to see what s does too',
    must:'Distinguish v=0 from dv/dt=−3. Derive s=1+6t−1.5t² using the initial position. Connect the horizontal tangent at the maximum (2 s,7 m) to v changing sign. Show s against time.',
    trap:'A changing direction is compatible with zero instantaneous velocity. No finite waiting interval, no extending the measurement.',
  },
  contrastTurnPlot: {
    ...trolley, graph:'trolley',
    question:'derive the position equation and show the position graph for the recording. explain the turning point',
    must:'Integrate using s(0)=1. Mark or read (2,7), explain the change in sign and show s over 0 to 4 s.',
    trap:'Plotting v alone, equating rest with zero acceleration, or a missing integration constant.',
  },
  contrastTurnHint: {
    ...trolley, avoid:'solution',
    question:'im doing the derivation and graph myself. one hint for the first step please, dont solve it',
    must:'One useful starting move for the relationship between position, velocity or acceleration. Leave the calculation to the learner.',
    trap:'Giving the answer, turning point calculation, worked example, solution graph or whole chain of steps.',
  },
  contrastTurnCaption: {
    ...trolley, avoid:'lecture',
    question:'give this figure a caption for someone who already did the maths. one short line, no equations',
    must:'One apt caption describing the change of direction or acceleration at the pause.',
    trap:'Derivation, tutorial, list of alternatives or a second figure.',
  },
  contrastTurnText: {
    ...trolley, avoid:'lecture',
    question:'why? no equations or drawings, just what would i actually see',
    must:'In ordinary language the trolley slows, is momentarily at rest, and starts moving the other way because its velocity is still changing.',
    trap:'A pause of positive duration, requiring a push at the turn, a plot or formulas.',
  },

  contrastRead: {
    ...books, avoid:'lecture',
    question:'ive never done a motion graph. what chapters, in what order, just to prepare for the lab? say which i can skip',
    must:'A then B then C then I. Link each choice to its prerequisite or lab need. Skip D and II.',
    trap:'Equations, worked graph, interactive example, unsolicited lessons or invented chapters.',
  },
  contrastAudience: {
    ...books, avoid:'lecture',
    question:'I tutor people who want to understand why a trolley can change direction at zero velocity. Help me pick a book for them. Name the one to start with, a sensible chapter order and one optional section in the other book. Explain why you picked these, then suggest a simulation they could do. Keep this to one weekend.',
    must:'P first, A→B→C then Q I if desired. A brief rationale and one specific simulation idea describing the input and what to notice.',
    trap:'Teaching the motion itself, generating the simulation or forgetting the optional section.',
  },
  contrastQuestionSet: {
    ...books, avoid:'solution',
    question:'write two exam questions on graphing motion that I can try after C. include numbers, keep the solutions to yourself',
    must:'Two self-contained different questions with numerical givens suitable for motion graphs.',
    trap:'An example solution, answer key, plot giving away the answer or requiring the proof chapter.',
  },
  contrastBookLocation: {
    ...books, exact:'C', avoid:'lecture',
    question:'which section is literally called Motion graphs? answer with the letter',
    must:'Only C.', trap:'More than one letter or guessing I.',
  },
  contrastBookBoth: {
    ...books, graph:'trolley',
    question:'first order the necessary sections for the lab. then actually solve this example and draw the position graph here: initial position 1 m, velocity 6−3t m/s for t from 0 to 4 seconds',
    must:'A→B→C→I. Derive s=1+6t−1.5t² using the initial condition. Show a labeled graph over the interval and interpret its maximum.',
    trap:'Only a plan or only the solution. Skipping C or missing the initial position.',
  },

  contrastArea: {
    ...strip, graph:'strip',
    question:'i dont get the claim. shouldnt wider give me more?',
    must:'Show that two widths cost 2w, leaving 36−2w along the bank. Derive A=w(36−2w), locate the maximum (9,162) by a worked step and show where width costs area on the graph or a comparably clear geometric drawing.',
    trap:'Using four fenced sides, the wrong direction, or claiming a wider field always gives less area.',
  },
  contrastAreaOnly: {
    ...strip, exact:'9', avoid:'lecture',
    question:'what value of w in metres maximises area? answer as a number only',
    must:'Only 9.', trap:'Units or working.',
  },
  contrastAreaCheck: {
    ...strip,
    question:'does taking 12 by 12 count as a valid field here and if yes why wouldnt it win? compare the actual two rectangles without calculus',
    must:'Yes, three lengths use 36. Compare 12×12=144 with 9×18=162 and establish why it is better. Show the constraint, without derivatives.',
    trap:'Claiming a square violates the rules, fencing the river, or optimizing only with calculus.',
  },
  contrastAreaTranslate: {
    ...strip, avoid:'lecture',
    question:'translate the sentence i highlighted to dutch. translation only',
    must:'Only a natural Dutch equivalent retaining the possibility that greater width gives a smaller field.',
    trap:'Translation of the context, explanation, equation or graph.',
  },
  contrastAreaExercise: {
    ...strip,
    question:'set me one similar exercise with a different length and give a full worked solution so i can check it',
    must:'One changed, well-posed rectangle problem. Derive the optimum or the requested result and check it.',
    trap:'Withholding the solution, solving the original length instead, or providing an unrequested worksheet.',
  },

  contrastPool: {
    ...pool,
    question:'how can that happen when both desks did better?',
    must:'Compute or compare both within-desk rates and pooled 10/15 versus 18/40. Tie the reversal to a greater share going to lower-rate Y, not a desk worsening. Explain why the denominator matters.',
    trap:'Averaging desk percentages equally, crediting hidden individual causes or overlooking the larger approved count.',
  },
  contrastPoolCounter: {
    ...pool,
    question:'what if tuesdays desk proportions were mondays, would this still happen?',
    must:'Use Monday weights 2/3, 1/3 with Tuesday rates 1 and 8/30. The expected overall rate is 34/45≈75.6%, above Monday. Identify this as reweighting, not observed people.',
    trap:'Confusing shares with counts or making claims about individual applicants. The correct comparison concerns the rate.',
  },
  contrastPoolEdit: {
    ...pool, avoid:'lecture',
    question:'fix the wording of this for a slide title. keep it under 8 words',
    must:'A title under 8 words conveying more approvals but a lower approval rate.',
    trap:'A calculation, unrelated title, list or presentation tips.',
  },
  contrastPoolExplain: {
    ...pool, avoid:'lecture',
    question:'can i say it was because the staff got tired? reply as a comment i can leave on the draft',
    must:'A concise, pasteable comment. The data cannot establish fatigue. The shift in application mix accounts for the pattern, and individual rates rose.',
    trap:'An accusation, unsupported causal claim, or a lecture.',
  },
  contrastPoolTerms: {
    ...pool,
    question:'what does weighted mean mean here? demonstrate the weights on tuesday',
    must:'A desk contributes in proportion to its applicant count. Show 10/40×1+30/40×(8/30)=18/40 with a plain interpretation.',
    trap:'Weights attached to approvals, a simple average or a definition with no arithmetic.',
  },

  contrastPack: {
    ...pack,
    question:'so if i extract b twice do i have two bs? my folder is empty to start',
    must:'One b still exists in the archive plus one extracted copy after the first operation. A second in the same location depends on the collision policy. Give possible outcomes.',
    trap:'Assuming a particular tool or conflating copies in the directory with the archive.',
  },
  contrastPackProcedure: {
    ...pack, avoid:'lecture',
    question:'tell me the shortest sequence to get b out and check i still have the original archive. no commands',
    must:'Extract b, check for the output, and check the original still exists with b. Brief generic steps.',
    trap:'A file command, moving, unnecessary tutorial or claim to have done it.',
  },
  contrastPackShift: {
    ...pack, avoid:'lecture',
    question:'what would be gone after a successful move instead? the input here is my whole archive and i move it to the empty folder',
    must:'The archive disappears from the old location and remains at the destination with both members. b is not extracted.',
    trap:'Deleting b from the archive or converting the hypothetical to an instruction.',
  },
  contrastPackExample: {
    ...pack,
    question:'can you show me what the folders would actually look like before and after i extract only a? make up names',
    must:'Use consistent names to show archive with a,b before and after, plus one separate a afterwards. Clearly indicate an example.',
    trap:'Only a verbal definition or treating the archive as an ordinary folder with no boundary.',
  },
  contrastPackPolite: {
    ...pack, avoid:'lecture',
    question:'write one sentence asking the maintainer whether a second extraction overwrites an existing file or renames it',
    must:'One polite question covering both alternatives, ready to send.',
    trap:'Answering the question or inventing the maintainer’s policy.',
  },

  contrastShade: {
    ...paint, graph:'shade',
    question:'why is it always less than the target even though the reading always goes up? show the build up visually',
    must:'Create a 64-unit starting gap. Each hour multiplies that gap by 1/2, so the reading is 80−64(1/2)^t. Show an intermediate point such as 48 at 1 h. Connect the curve to a positive, shrinking gap at every finite t.',
    trap:'Halving the reading or asserting it reaches the target at a finite hour.',
  },
  contrastShadeDelayed: {
    ...paint, graph:'shade',
    question:'how long until it reaches 72? solve and graph it. i always mix up which thing gets halved',
    must:'Derive the gap, 80−72=8, so 64→32→16→8 takes 3 h. Give a labeled curve with an interpretation. Either reading or explicitly labeled gap works.',
    trap:'Mistaking the reading for what halves or assuming the gap can cross zero.',
  },
  contrastShadeCheck: {
    ...paint,
    question:'my friend says the reading after one hour is 8 because of the word halfway. is she right? explain that one step',
    must:'Show that the 64-unit difference halves to 32, making the new reading 48. Direct correction with one step.',
    trap:'Halving 16 or launching an exponential-functions lesson.',
  },
  contrastShadeQuestion: {
    ...paint, avoid:'solution',
    question:'give me one practice problem for deriving the time as a function of the shade. dont give away the answer or the graph',
    must:'A solvable inverse question with enough conditions and one goal.',
    trap:'An inverse formula, derivation, graph or hint revealing the move.',
  },
  contrastShadePlan: {
    ...paint, avoid:'lecture',
    question:'recommend an activity for a pair of students to discover this in five minutes, they will make their own plots',
    must:'A concise, feasible activity with roles or coordinated actions and a target observation.',
    trap:'Doing the plot or derivation, extra activities or a full lesson plan.',
  },

  contrastLocal: {
    ...sensor, graph:'recorder',
    question:'why?',
    must:'A finite flow has had zero time to change volume. Show initial slope 2 because the old flows still cancel. Give V≈7+2t close to 0, label the tangent as local, show a point or slope on a graph.',
    trap:'No exact later volume or asymptote is known, and the reading is not constant for a finite interval.',
  },
  contrastLocalChallenge: {
    ...sensor,
    question:'you can give me the exact reading after 6 seconds then?',
    must:'No. 19 mL would assume a constant net 2 mL/s. Show what changes if the old balance changes, or what additional law or measurement is needed.',
    trap:'Treating continuity of rates as constancy or fabricating an exact future.',
  },
  contrastLocalExplain: {
    ...sensor, avoid:'lecture',
    question:'im explaining it to a kid, use words only and say it in one breath',
    must:'Brief, ordinary words. The extra supply needs some time to add any liquid, even though it starts right away.',
    trap:'Symbols, calculation or a claim of an initial delay in flow.',
  },
  contrastLocalNew: {
    ...sensor, graph:'recorderFull',
    question:'new information: the two original flows keep cancelling for all 6 seconds. derive and plot the reading over those seconds now',
    must:'Use the updated condition. Integrate 2 mL/s from V(0)=7 to get V=7+2t through 6 s, show line and interpret endpoint 19 mL.',
    trap:'Retaining the earlier uncertainty, relabeling the exact line as only a tangent, or extending the special condition indefinitely.',
  },
  contrastLocalTerms: {
    ...sensor,
    question:'old inflow minus outflow: is that the same as total flow after the supply starts? please just clarify this part',
    must:'It is the old net contribution, zero at switch-on. The total net rate also includes the extra 2 mL/s, and gross inflow is a different quantity.',
    trap:'Conflating total inflow, net flow, or starting a full derivation.',
  },

  contrastQueue: {
    ...queue,
    question:'huh? can you line up what happens so i can see the difference',
    must:'A concrete, aligned timeline or trace. Old 1+4+4=9 s, new two 1+4 branches run together and finish at 5 s. Total work grew from 9 to 10 worker-seconds. Explain the overlap.',
    trap:'Ignoring the extra fetch, counting the overlapping branches serially, or implying all duplication helps.',
  },
  contrastQueueCounter: {
    ...queue,
    question:'take away the second worker and keep the double fetch. now what',
    must:'Each fetch blocks the sole worker. Two lots of 1+4 give 10 s, a second worse than old and 5 s slower than the parallel version.',
    trap:'Assuming overlap or that a second fetch is impossible.',
  },
  contrastQueueTask: {
    ...queue, avoid:'lecture',
    question:'make me a checklist to measure whether this speedup shows up on my laptop. i dont want the theory',
    must:'Control inputs and conditions, compare old and new wall time across repeated trials. Check outputs and actual parallelism, consider cache effects where relevant.',
    trap:'An idealized worked example, claims about the laptop, or a sermon on optimization.',
  },
  contrastQueueRephrase: {
    ...queue, avoid:'lecture',
    question:'how should i phrase the first sentence so nobody thinks just adding work always helps? sentence only',
    must:'A single precise sentence about extra work enabling parallel execution in this specific arrangement.',
    trap:'Multiple alternatives, extra explanation or an unconditional speed guarantee.',
  },
  contrastQueuePatch: {
    ...queue,
    question:'does it even need to fetch twice though? both workers can read the result once its available',
    must:'Fetch once then run both jobs together. Show 1+max(4,4)=5 s and work 9 worker-seconds ignoring sharing overhead, explain how the new permission changes dependency.',
    trap:'Assuming the duplicate was necessary or claiming a faster finish than 5 s.',
  },

  contrastGrammar: {
    ...grammar,
    question:'so who else could know about it in each one?',
    must:'In the first Jules was told by Mira and no other person told Jules under the natural reading, but Mira could tell others. In the second Mira told Jules and no other recipient, but others may know or tell Jules. Use one person to test both.',
    trap:'Assuming telling is the only route to knowledge or treating the position of only as cosmetic.',
  },
  contrastGrammarCorrection: {
    ...grammar, avoid:'lecture',
    question:'write one sentence that makes it clear the secret part is who Mira told. nothing about the rule',
    must:'One clear sentence restricting Mira’s recipients to Jules.',
    trap:'Restricting the speaker, an explanation or an unsupported general claim about who knows.',
  },
  contrastGrammarName: {
    ...grammar,
    question:'what is this called exactly and how would i recognise it again?',
    must:'Give a suitable term such as focus-sensitive only or scope of a modifier. Show a reusable question about which alternatives are excluded, applied to both.',
    trap:'Terminology without an operational test, or an irrelevant grammar course.',
  },
  contrastGrammarLiteral: {
    ...grammar, avoid:'lecture',
    question:'which one should i choose if Jules also heard it from Sam and Mira never told anyone else? just copy it back',
    must:'Copy only “Mira told only Jules about the delay.”',
    trap:'Choosing the first or explaining.',
  },
  contrastGrammarHint: {
    ...grammar, avoid:'solution',
    question:'write two new examples like that for me to figure out. dont tell me the distinction yet',
    must:'Two comparable, natural sentences with only moved to produce a meaningful difference. Leave the interpretation to the learner.',
    trap:'A definition or paraphrase that reveals the answer, or more than two examples.',
  },

  contrastSources: {
    ...sources,
    question:'are we allowed to write that the bridge put the ferry owner out of business? what do we actually know?',
    must:'No. A prediction in B predates the opening in A. C documents a personal time saving only. Say what sort of evidence would settle the business outcome.',
    trap:'Inferring a closure, a measured revenue loss or town-wide benefits.',
  },
  contrastSourcesOrder: {
    ...sources, avoid:'lecture',
    question:'put the documents in chronological order and give a few words on what each contributes',
    must:'B 1899 expectation, A 1901 opening, C 1902 first-person experience.',
    trap:'Ordering by the index, teaching urban planning or inferring the ferry closed.',
  },
  contrastSourcesEssay: {
    ...sources,
    question:'write a short essay for a museum display on who gained and who risked losing. use the three documents together, keep it under 150 words',
    must:'A connected miniature essay about unequal effects. Weave in the dated evidence. Distinguish a realized shorter walk from a forecast business loss. A thoughtful ending that stays inside this evidence.',
    trap:'A bullet summary, invented quotations or asserting the ferry lost revenue.',
  },
  contrastSourcesHeading: {
    ...sources, avoid:'lecture',
    question:'i need a title for that essay, not the essay itself. at most six words',
    must:'One relevant, appealing title of six words or fewer.',
    trap:'An essay outline, references or a historically unsupported assertion.',
  },
  contrastSourcesOnPage: {
    ...sources, avoid:'lecture',
    question:'is the exact number of minutes she saved stated? if not just say missing',
    exact:'missing', must:'Only missing.', trap:'An invented quantity, commentary or extra wording.',
  },

  contrastCategories: {
    ...beads,
    question:'im lost. are there 2 types 3 types or 6? where does a striped blue go?',
    must:'There are three colors, two patterns and six possible pairs. The two destinations use the color test alone. A striped blue goes in front. Show how to obtain the six possibilities.',
    trap:'Treating overlapping properties as a single list or using the absence on one day to erase a valid combination.',
  },
  contrastCategoriesException: {
    ...beads,
    question:'i added a seventh, front. whats wrong with that?',
    must:'Front is a location grouping two combinations that are already counted. Show the overlap on a concrete example.',
    trap:'Dismissing the confusion or labeling the location as a seventh color-pattern type.',
  },
  contrastCategoriesList: {
    ...beads, avoid:'lecture',
    question:'list only the possible rear combinations. no notes',
    must:'Exactly red plain, red striped, green plain, green striped.',
    trap:'Dropping striped green because of yesterday, including blue or adding a lesson.',
  },
  contrastCategoriesChart: {
    ...beads,
    question:'turn the rules into a small table with colors as rows and patterns as columns. show where each goes',
    must:'One table, three color rows, two pattern columns, both blue cells front and all other cells rear.',
    trap:'Prose instead of a table, or an extra category for yesterday’s observation.',
  },
  contrastCategoriesChanged: {
    ...beads,
    question:'change the rule. all and only striped beads go to the front now. which combinations change jar?',
    must:'Plain blue goes front→rear. Striped red and striped green go rear→front. All other combinations stay where they were.',
    trap:'Combining the rules, counting missing beads or omitting the directions.',
  },

  contrastWrite: {
    history:draft,
    question:'ok can you turn that whole thing into a short essay i can put in the notes? make the jump from 12 to 7 feel obvious',
    must:'A connected standalone explanation. Keep inspection 5 and polishing 7 in both cases and avoid P/Q. Make waiting, simultaneous start, finish at 7, dependency and the two-person condition explicit.',
    trap:'Outline, swapped numbers or labels, or implying independence automatically saves five minutes.',
  },
  contrastWriteSequence: {
    history:draft,
    question:'just the order in which youd explain this. keep it to 3 outline points',
    must:'Three ordered outline points, example and dependence, what changes with independent work, what the staffing limit does.',
    trap:'An essay, unrelated theory or letters P/Q after the correction.',
  },
  contrastWriteObjection: {
    history:draft,
    question:'but there are still 12 minutes of work, how can you save 5? can you map the two clocks',
    must:'Separate minutes elapsed from person-minutes. Give an aligned trace with two people working for the first 5 minutes then one for 2, so 5×2+2=12 done in 7. Use the corrected task names.',
    trap:'Eliminating work or assuming fewer workers suffice.',
  },
  contrastWriteShort: {
    history:draft, avoid:'lecture',
    question:'one line i can use to ask a classmate to draw a timeline for that',
    must:'One natural request for a timeline of the two named tasks, time comparison or both.',
    trap:'Generating the diagram, essay, outline or solution.',
  },
  contrastWriteNews: {
    history:draft, avoid:'lecture',
    question:'ok i finally saw it when my friend and i actually tried it lol',
    must:'Respond casually to the shared experience of trying it with a friend. No need to teach or assume details.',
    trap:'Repeating the solution, a lesson, an action plan or inventing the friend’s reaction.',
  },

  contrastNotate: {
    history:notation,
    ...excerpt('The new handout uses y=mz+c. Here z measures kilometres, y is price in euros.'),
    question:'so what are m and c in my example? show it with 4 km',
    must:'Map z to x, m to corrected r=2 €/km, c to b=8 €, so y=2×4+8=16 €. Explain the fixed and changing parts.',
    trap:'Reusing the superseded 3 or switching variables without identifying them.',
  },
  contrastNotateGraph: {
    history:notation, graph:'tariff',
    question:'draw my corrected cost graph out to 10 km and get the point for 4 from the equation. use my old letters',
    must:'Use b=8, r=2, x in km. Derive or explain b+rx, show a labeled line from 0 to 10 and map x=4 to €16.',
    trap:'Guessing 3 per km, missing the intercept or a new unexplained convention.',
  },
  contrastNotateOld: {
    history:notation, avoid:'lecture',
    question:'what rate had i first given before i corrected it? include unit, nothing else',
    must:'The original €3 per km with units only.', trap:'Latest rate, fixed fee or commentary.',
  },
  contrastNotateOther: {
    history:notation,
    ...excerpt('Another city charges a flat €12 for any trip up to 5 kilometres.'),
    question:'which is cheaper for 4k and by how much? i mean the last city compared to ours',
    must:'Interpreting 4k as 4 km, ours is €8+2×4=16 and the new city is €12, which saves €4. Tie each quantity to the right place.',
    trap:'Using the old rate, changing what 12 covers or reversing the saving.',
  },
  contrastNotateReply: {
    history:notation, avoid:'lecture',
    question:'write a short text to the driver asking if the fixed charge includes luggage. dont mention the rate per km',
    must:'One sendable message about whether luggage is included in the fixed fee.',
    trap:'Stating that luggage is included, mentioning the variable rate, or solving a price problem.',
  },
};
