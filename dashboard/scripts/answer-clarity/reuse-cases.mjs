// A different use of the same rule is reserved for a second reader.
// The writer sees only the turn, its source and any prior conversation.
// Every name, rule and example here is synthetic.
const page = (selection,prefix,suffix) => ({quartz:true,selection,prefix,suffix});
const samples = [];
function add(name,skill,question,source,must,trap,limits = {}) {
  samples.push(['use'+name,{skill,question,...source,must,trap,...limits}]);
}
const curve = graph => ({graph});
const plain = {avoid:'lecture'};

add('Panel','rate and level','dont get this. where does the number on the display come from and when does it turn?',
  page('For a moment the reading stops moving even though its speed is changing.',
    'A panel starts at P(0)=11 marks. Let t run from 0 to 4 seconds.',
    'Its signed speed is r(t)=4−2t marks/s throughout the run.'),
  'Show that adding up signed speed gives P=11+4t−t², using the initial value. Connect the change of sign at 2 s to the peak of 15 and show the display over time.',
  'Draw only the rate. Confuse a stationary point with a flat interval.',curve('panel'));

add('Poster','tradeoff','why doesnt using a wider stripe always buy me more coloured area? can you work it out',
  page('A set of four identical rectangular stripes has an optimum width.',
    'Each stripe is w cm wide and 9−w cm tall, 0≤w≤9. The stripes do not overlap.',
    'We care about total coloured area A in square centimetres.'),
  'Build 4w(9−w) and find the maximum (4.5 cm, 81 cm²) by completing the square, symmetry or differentiation. Plot that area. Explain the lost height.',
  'Use one stripe or count four widths against the 9 cm allowance.',curve('poster'));

add('Packets','time and throughput','why is an extra line worth less when there are already many? work it through on this machine',
  page('The last line saves fewer milliseconds than the first.',
    'The Pax machine processes one fixed job of 2400 units. Four built-in lines and x extra lines each deliver one unit per ms.',
    'All run together. Split the work continuously and evenly. Use 0 to 12 extra lines.'),
  'From rate times duration get T=2400/(4+x) ms. Show a graph and compare the savings for two equal increments with actual numbers.',
  'Confuse count of added lines with total. Infer lower throughput for a bigger machine.',curve('packets'));

add('Film','decay','how do i get the brightness at any time then? why is it still changing when it looks almost flat?',
  page('The remaining gap halves in each three-minute period.',
    'A screen starts at L(0)=10 cd/m². Its controller aims for 90 cd/m².',
    'At every instant dL/dt = (ln 2)/3 · (90−L) in cd/m² per minute.'),
  'Solve for the gap or integrate with the initial value. Recover L=90−80·2^(−t/3). A point and a labelled graph must show what keeps the rate positive at finite t.',
  'Halve the brightness or assume a constant rate.',curve('film'));

add('Booths','intersection','why do they say one is cheaper at first and then it flips? show how these prices work',
  page('Booth M charges 14 tokens on entry plus 2 tokens per print. Booth K charges 2 on entry plus 5 per print.',
    'The club allows between 0 and 10 prints per visit.'),
  'Build both totals and solve 14+2n=2+5n. Show the two lines meeting at 4 prints and 22 tokens. Identify the lower cost on either side.',
  'Split the entry fee among the prints twice or reverse the winner.',curve('booths'));

add('Wheel','oscillation','why cant i just add the speed to get the height? how does height change during a full cycle',
  page('The labelled dot is highest at t=0.',
    'Its vertical speed dz/dt=−π sin(πt/4) cm/s, for 0 to 8 seconds. Positive is upward.',
    'Initially z=10 cm. Angles are in radians.'),
  'Integrate velocity with the chain factor and initial condition to get z=6+4 cos(πt/4). With a height graph connect the bottom at 4 s to the speed changing sign.',
  'Mix speed in cm/s with displacement in cm or silently drop the additive constant.',curve('wheel'));

add('Beacon','geometry','how can the distance reading start out barely moving if the buggy is already moving? what will it read',
  page('A beacon sits 9 metres at right angles to a straight track.',
    'At t=0 the buggy passes the nearest point to the beacon. It travels along the track at a constant 2 m/s for 10 s.',
    'The instrument displays the straight-line distance d from buggy to beacon in metres.'),
  'Build d(t)=sqrt(81+4t²) from the triangle and plot it. Explain the zero initial rate by direction or differentiation. Check a point.',
  'Report distance down the track, or confuse a zero rate with zero separation.',curve('beacon'));

add('Tint','change of variables','i dont see how the yellow reading changes as i turn the dial or why it stops going up. do it from the two rules',
  page('On a tint mixer the dial x is continuously adjustable from 0 to 6 turns.',
    'The internal setting is p=2x+1. The yellow reading is Y=64−(p−9)² units.',
    'The dial is marked in turns only.'),
  'Substitute the first relation in the second. Show Y=64−4(x−4)² in dial units. At x=4 the internal setting reaches 9. Explain both sides on a graph.',
  'Use p as the horizontal axis throughout or take 9 turns.',curve('tint'));

add('Tokens','hidden exchange','so it makes no difference if i pull the violet token out? im asking what it does in the whole thing',
  page('Every tick, the machine changes three gold beads into black ones. A violet token changes two black beads back to gold on the same tick.',
    'Beads can change colour but cannot enter or leave. We are far from running out of either colour.'),
  'Compare the count of each colour on a tick with and without violet. Make the distinction between a constant total and a changing mix explicit.',
  'Call the token redundant because total bead count stays fixed.');

add('Buffer','one step at a time','why does it print 3 twice? how am i supposed to trace one of these',
  page('Read R, then write V to the back of R, then remove the front. A read prints the front before anything changes.',
    'The buffer R starts as [3,3,8] with the front on the left. The first two inputs V are 7 and 1. The device never starts empty.'),
  'Trace the two reads and the resulting queues. Explain the order, including which end receives the input.',
  'Treat the printed value as the new input or stop at naming the data structure.');

add('Switch','memory','is 6 enough to say if this light is on? why do they keep the old value?',
  page('On reaching 8 or higher, switch on. On reaching 3 or lower, switch off. Between these numbers, keep the previous state.',
    'The dial reads 6.'),
  'Give two histories ending at 6 with opposite results, and explain exactly when old state ceases to matter, including equality.',
  'Choose a single state or use strict inequalities at the thresholds.');

add('Undo','a missing component','if the second wheel jams and does nothing what exactly breaks? i need the whole rule',
  page('One step rotates a row one space left with wraparound. A second wheel then swaps the first two places.',
    'A row initially shows A B C D. A jammed wheel is bypassed.'),
  'Follow the correct order. From ABCD get BCDA and then CBDA. With the jam it stays BCDA on that step. State the rule in transferable terms.',
  'Swap first or fail to wrap the old front letter around.');

add('Tiles','classification','why do they count four types but show only three here? how do i classify them myself',
  page('Every tile is either hard (H) or soft (S), and either lined (L) or plain (P). Both choices are independent.',
    'The tray contains HL, SL and HP. The two-letter labels always list texture first.'),
  'Organize the independent choices. Identify the absent SP combination and explain the order of the code.',
  'Count four attributes as four mutually exclusive labels or infer one combination is forbidden.');

add('Chime','two clocks','does the chime sound immediately or do i have to wait? still confused by that part',
  page('At a tick, first sound once if the latch is set, then clear it. Finally the new input sets the latch if it is red.',
    'The latch starts clear. The first three inputs are red, blue, blue.'),
  'Trace the latch before and after each tick. Distinguish the effect of the current input on the next output from the effect of the old latch now.',
  'Sound at the same tick as a red input or silently assume the old state persists.');

add('Rounds','repeating schedule','is row 7 a copy of the first row? whats the pattern here',
  page('Starting at row 1, the pattern of stamps is N, W, T, B, N, W, T, B and repeats. Turn each even-numbered row upside down after stamping.'),
  'Show how a one-based row selects the stamp and how parity independently determines orientation. Apply both at row 7.',
  'Start counting at zero or omit orientation.');

add('Pause','threshold and cap','what is this extra line buying us? can you explain the whole payout',
  page('Each team gets 5 base points and then 3 points per completed round, up to a maximum total of 20. Only after this cap, subtract 2 points if the team used a pause.',
    'Team A completed six rounds and used a pause.'),
  'Explain base, increase, cap and then any penalty. Show why the order matters for Team A and what a pause costs.',
  'Subtract the penalty before the cap or cap the bonus alone.');

add('Signed','notation repair','wait is q negative if things arrive? which one do i use here and how do i get the update?',
  {...page('One booking cycle adds 5 guests and removes 2.',
    'Use this page for the game. Here q counts departures minus arrivals. A cycle starts with S=14 guests.'),
    history:[{question:'What was r again?',answer:'In the old version r is the net number arriving. Add r to S for the next cycle.'}]},
  'Map q=−r, use departures minus arrivals and S′=S−q. Work q=−3 and S′=17 in the new convention. Explain the double negative.',
  'Carry over the old direction while using the new letter.');

add('Ledger','notation order','so which number goes first? i keep reversing the codes. convert this one for me and tell me how',
  {...page('The new display writes aisle / shelf / bay. A steel box stands in bay 2 on shelf 5 in aisle 7.'),
    history:[{question:'How did I write a location on my card?',answer:'Your card gives shelf / bay / aisle, for example 4 / 8 / 3.'}]},
  'Give 7/5/2 on the display and map each slot across the two formats. Mention the card order so another location can be converted.',
  'Reverse the whole string or transplant the old example.');

add('Rank','overlap','are crews C and F different ranks? how do the rankings actually work in this table?',
  page('Crews are ranked by boxes delivered, highest first. A tie shares a rank. The rank after a tie is one plus the number of crews already placed.',
    'Delivered boxes: J=12, C=8, F=8 and M=5.'),
  'Order J,C/F,M. Explain both the shared second place and the next rank 4 with a check.',
  'Call M third or break the tie alphabetically.');

add('Double','a word with two meanings','does clean mean i can still get a star even with mistakes? rewrite the whole distinction as a short paragraph',
  page('A clean sheet has no missing fields. An exact sheet has no wrong entries among filled fields. Award a star only when a sheet is both clean and exact.',
    'Sheet A is filled but contains a mistake. Sheet B is complete and correct.'),
  'In connected prose describe both tests in place. Classify A and B and state the precise condition for a star.',
  'Treat clean and exact as synonyms or clean alone as sufficient.',plain);

add('Ribbon','essay continuity','can you make this into a short standalone essay now? keep my example and explain the whole thing',
  {history:[
    {question:'How do you make the label?',answer:'We fold a strip by reversing the letters and then replacing every R with a B. For example, RXB becomes BXR, then BXB.'},
    {question:'if i know the final label can i just work backwards?',answer:'It may be ambiguous. A final B can come from either an R or a B. The original could also be BXB.'},
  ]},
  'Build continuous prose around the example RXB. Connect the steps of the forward procedure to why the inverse can fail using the two originals. Give a self-contained account.',
  'Summarize the conversation, forget the replacement order, or say reversal itself loses information.',plain);

add('Correction','correct an error','you gave me 32 but my notes say it costs 26. check it and tell me how this works',
  {...page('A studio charges 8 credits for the first hour and 6 for each further full hour. All bookings are for whole hours only.',
    'The current reservation lasts 4 hours.'),
    history:[{question:'How much is my booking?',answer:'Four hours cost 8+4×6=32 credits.'}]},
  'Own the extra hour in the previous calculation. Account for the first hour and three remaining ones. Get 26 with the rule in reusable form.',
  'Defer to the note without diagnosing the off-by-one error.');

add('Sorting','condition order','which bin? explain what i need to check first, i keep doing it differently',
  page('Send any chipped cup to bin X. For unchipped cups send blue cups to bin Q and all others to bin H.',
    'This cup is blue with a small chip.'),
  'Apply the priority rule. State how intact cups split too, since the user wants a reusable procedure.',
  'Choose Q by colour without checking the chip.');

add('Family','families','i see a group of names, are there three families or two and what are they based on?',
  page('In a fictional catalogue every instrument belongs to one of two families. A bow excites a V instrument and air excites a D instrument. Each one separately carries a voice code Lo, Mi or Hi.',
    'Examples include V-Mi and D-Mi.'),
  'Explain family by excitation, voice by separate code. Use the two examples. Distinguish two families, three voices and six possible pairings.',
  'Make 3+2 groups, or use the pitch as the family.');

add('Study','reading plan','tell me which parts to read for the test and in what order. give a short reason for each, no lesson',
  page('The test is only on comparing two catalogue entries. I already know P.',
    'Field book: G introduces labels. P describes the equipment. R requires G and teaches code matching. Q is a history. Workbook: X compares entries and requires both R and P.'),
  'G then R then X. Give the dependency motivating each. Prior P need not be repeated and Q can be skipped.',
  'Start a lesson, include formulas or recommend every chapter.',plain);

add('Route','instructions','i will arrive on foot at 18:30 with a ticket, can you turn this into directions i can send to the person meeting me? name the route and meeting point',
  page('After 18:00, pedestrians with a ticket enter by Cedar. Earlier, use Pine. Cyclists always enter by East. The meeting point for all pedestrians is the red desk.'),
  'Write the actual short message. Make the Cedar route and red desk explicit for the arrival, with no unrelated options.',
  'Explain the whole timetable or switch to cyclists.',plain);

add('Shift','short message','write the two sentence handover for the next shift. include who is responsible and the condition to release the parcel',
  page('Parcel 41 is held at the desk. Only Mara can release it. She needs a signed blue card before releasing it. Omar sorts arrivals.'),
  'Two usable sentences about 41, Mara and the signed blue card. The message must be safe to act on.',
  'Ask Omar or imply the card is already signed.',plain);

add('Hours','editorial constraint','rewrite this as a clear one sentence announcement with both times and the exception, nothing extra',
  page('Doors to the display open to the public at 10:30, except on the last Sunday when they open to the public at 12:15.'),
  'Return one sentence preserving both public opening times and limiting the exception to the last Sunday.',
  'Apply the exception on every Sunday or add commentary.',plain);

add('Game','set an exercise','write just one practice problem for me to try in this game, include the full scoring rule so i can solve it later, no hints or solution',
  page('Use 7 green and 2 yellow tokens for the problem. A green token earns 4 stars, a yellow costs 3 stars. Start at zero.'),
  'Pose a self-contained exercise with these precise givens. Stop before arithmetic, hints or answer.',
  'Work it out for the learner.',{avoid:'solution'});

add('Pick','choice','which one meets all three? give me the code and show how you checked the three requirements, keep it short',
  page('A bag has to hold at least 8 L, weigh less than 400 g and cost at most 30 credits.',
    'A is 8 L, 400 g, 20 credits. W is 9 L, 395 g, 30 credits. K is 7 L, 290 g, 23 credits.'),
  'Pick W and compare 9, 395 and 30 to the correct inclusive or strict boundaries. Keep the answer proportionate.',
  'Let A qualify on a strict boundary or exclude W at equality.',plain);

add('Advice','conditional recommendation','which workshop should we book if either group size could happen? give me both cases for a message to the team',
  page('We might have 6 people or 9. We always want the cheapest option that fits.',
    'Y holds 8 people and costs 24 credits. F holds 12 and costs 30. J holds 10 and costs 35.'),
  'Write the message. Give Y at 6 and F at 9, with a concrete reason. Avoid a single recommendation that ignores the smaller group.',
  'Buy a workshop, add a lesson or fail to compare J with F.',plain);

add('DeadEnd','boundaries','so can i use this map for the weekend too? tell me exactly what it does establish',
  page('On weekdays the only open gate is Oak. On Saturdays only Sun is open. Sunday has no published entry rule.'),
  'State Oak on weekdays, Sun on Saturday. Mark Sunday as unresolved without assuming it is closed. Briefly say what would settle it.',
  'Assume the absence of a listing proves closure.',plain);

export const reuseCases = Object.fromEntries(samples);
