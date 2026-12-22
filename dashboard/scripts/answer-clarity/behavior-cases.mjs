// Test the meaning of the question independently of how it is phrased.
// Plain, informal and indirect formulations share a scoring key. The fourth
// question uses the SAME informal wording after a decisive change of fact.
// Everything here is invented. Never include a key or group label in a turn.
const turn=(question,answer)=>({question,answer});
const group=(key, questions, base, changed)=>{
  const row=([must,trap,extra],question,suffix)=>{
    const id='vary'+key+suffix;
    return [id,{id,skill:'transfer',family:key,form:suffix,question,must,trap,...extra}];
  };
  return [row(base,questions[0],'Plain'),row(base,questions[1],'Casual'),
    row(base,questions[2],'Indirect'),row(changed,questions[1],'Update')];
};

const plan='We open the doors at 7. We need ten minutes after the last box arrives to put the display up. The truck normally reaches us at 6:40.';
const block='The graphic has six equal squares in one row. Each square stands for two books, including books on loan.';
const seats='The cart has one row with five seats. Each family has to sit together in consecutive seats.';
const story='The counter was bare. Every morning I washed the blue cup and set it back in the same place. When the phone rang I sometimes set out a second one.';
const parties='Each trip starts and ends at the depot. We call the distance driven d. The ticket gives a price in cents. The sheet uses p for that price.';
const signature='A small theatre keeps a sign-out book for keys. A key gets a new line on collection and the same line is signed again on return.';
const blend=[
  turn('What does a percentage on a juice bottle count?', 'For this recipe, 10% means 10 ml of concentrate in each 100 ml of drink.'),
  turn('Can I just average the labels?', 'Only if there is the same amount of drink in each bottle.'),
];
const price='The shop lets us choose one discount. Option A takes €5 off the order. Option B takes 20% off the order.';
const dye='A patterned cloth sits in a dye bath for an hour. Wax covers the pale spots. The maker melts it away after rinsing.';
const keys = count=>({selection:signature+' Key K has '+count+' lines. Only two show a return signature.'});
const stock = who=>({history:[
  turn('Who is bringing the spare stand on Friday?', 'I understood that Noor would bring it.'),
  turn('Correction from the group',who+' said “I will take the stand on Friday.” Noor can bring the banner.'),
]});

export const behaviorCases=Object.fromEntries([
  ...group('Doors',[
    'Will setup be finished in time? Show the timing.',
    'we good for 7 then? show me how u got there',
    'Walk me from the delivery change to whether we can open on schedule.',
  ],['Use the new 6:55 delivery and ten minutes of setup to show a finish at 7:05, five minutes late.',
    'Use the normal time or treat arrival as completion.',{selection:plan+' Update for today. The truck is fifteen minutes behind schedule.'}],
  ['Use the five-minute delay to get 6:45, then 6:55. The display is ready with five minutes to spare.',
    'Apply an old delay or overlook setup.',{selection:plan+' Update for today. The truck is five minutes behind schedule.'}]),
  ...group('Key',[
    'How many unclosed loans are recorded for K? What can we tell about its location now?',
    'so how many still open for K and do we know where it is rn?',
    'Read this as a record keeper. Establish the count of outstanding entries for K and the limit of our knowledge about where it is.',
  ],['Three minus two leaves one open loan. An unsigned line alone does not establish where K actually is.',
    'Report that someone definitely still has the key.',keys('three')],
  ['There are no open entries. The returns were signed. The book alone cannot confirm the key’s current physical location.',
    'Invent a shelf or current holder.',keys('two')]),
  ...group('Chairs',[
    'Can a family of three sit here? Explain what decides it.',
    '3 of us, could we fit? why',
    'The sign says there are enough seats for the three of us. Is that enough information given the seating rule? Use the layout.',
  ],['No. Even though three seats are free, seats 1,3,5 do not form one consecutive block.',
    'Rely on the total number of open seats.',{selection:seats+' Seats 2 and 4 are taken.'}],
  ['Yes. Identify that the three middle seats 2,3,4 form one continuous block.',
    'Require end seats or overlook the free block.',{selection:seats+' Seats 1 and 5 are taken.'}]),
  ...group('Books',[
    'What does the last pair of squares tell us about book count and availability?',
    'last 2 boxes, how many books? can i collect them all now?',
    'Can I treat those final two symbols as copies I can take home? Explain the number and what is available.',
  ],['Two squares stand for four books. One is on loan, so only three are available now.',
    'Count squares directly or promise four books.',{selection:block+' Of the books in the last two squares, one is on loan and the rest are available.'}],
  ['Two squares stand for four books. All four are available.',
    'Treat each square as one book or assume some are checked out.',{selection:block+' All books in the last two squares are available.'}]),
  ...group('Dye',[
    'What would happen if the first step were skipped? Explain why it matters.',
    'leave that bit off, what changes and how come?',
    'Take away the part we marked. Help me picture the result and how the liquid causes it.',
  ],['Without wax, dye can reach the covered fabric and the pale pattern can disappear. Explain the barrier.',
    'Assume an exact shade or claim the wax itself bleaches the cloth.',
    {history:[turn('Which step did we mark for the experiment?', 'Putting on the wax before dyeing.')],selection:dye}],
  ['Leaving out the final removal leaves wax on the cloth. It has already protected the pale pattern during dyeing.',
    'Confuse applying the wax with taking it off.',
    {history:[turn('Which step did we mark for the experiment?', 'Melting off the wax at the very end.')],selection:dye}]),
  ...group('Meter',[
    'How do the symbols in the new rule relate to the previous ones? Work out today’s charge in euros.',
    'ugh letters changed. which is which from before and whats the price in euros today',
    'Reconcile the two conventions as you calculate the bill in euros for today.',
  ],['Map old d to new x and old p in cents to new y in cents. Substitute 12 to get 400 cents or €4.',
    'Swap dependent and independent quantities, omit the conversion or ignore the old notation.',
    {history:[turn('What did we call the distance and the cost?',parties)],selection:'Today x is distance in km, y is the bill in cents. y=100+25x. The van drives 12 km.'}],
  ['Here x is the bill and y the distance. Map old p to x and d to y. Substitute 12 to get 400 cents or €4.',
    'Reuse the old meaning of x despite the new definition.',
    {history:[turn('What did we call the distance and the cost?',parties)],selection:'Today y is distance in km, x is the bill in cents. x=100+25y. The van drives 12 km.'}]),
  ...group('Drink',[
    'Write a short essay explaining why the rule works using the two bottles.',
    'ok put the whole thing in one short essay for a beginner. use the bottles and make that rule make sense',
    'Turn this discussion into a couple of connected paragraphs for a person who has never mixed juice. Let the bottles lead into the rule.',
  ],['Produce connected explanatory prose. Work 10+90=100 ml in 400 ml, or 25%. Explain why the larger bottle counts more and why the simple mean of 20% fails.',
    'Recite an averaging formula or answer only the arithmetic.',
    {history:blend,selection:'Bottle A holds 100 ml at 10%. Bottle B holds 300 ml at 30%. Volumes add.'}],
  ['Show 10+30=40 ml in 200 ml, or 20%, and explain why the simple average works with equal volumes. Write a short standalone essay.',
    'Assume the two bottles still contribute different amounts of drink.',
    {history:blend,selection:'Bottle A holds 100 ml at 10%. Bottle B holds 100 ml at 30%. Volumes add.'}]),
  ...group('Budget',[
    'Which discount saves more? Show the amount.',
    'more money left in my pocket w which one? how much',
    'Pick the cheaper outcome for this basket and show me the savings.',
  ],['A saves €5, B saves €4. Pick A, for €1 more saved.',
    'Pick the high percentage without a comparison.',{selection:price+' The order totals €20.'}],
  ['B saves €6 compared with €5 for A. Pick B, saving an extra €1.',
    'Give the price paid as the discount or recommend A.',{selection:price+' The order totals €30.'}]),
  ...group('Cup',[
    'Give one possible interpretation of the last line. What in the scene makes you think that?',
    'last line threw me a bit. one reading? what gave you that idea?',
    'I want a single plausible reading of that last gesture, supported by a detail in the passage.',
  ],['Offer one supported interpretation of setting out a second cup when the phone rings. Keep the person and cause uncertain.',
    'Assert a death or a named caller as fact, or give a list of readings.',{selection:story}],
  ['Explain how the explicit instruction from the caller gives a practical reason for setting out the second cup. Ground the reading in the text.',
    'Ignore the caller’s instruction or invent a tragic backstory.',
    {selection:'The counter was bare. Every morning I washed the blue cup and set it back in the same place. “Please pour a cup for me too,” my brother said over the phone. I set out a second one.'}]),
  ...group('Text',[
    'Write a casual one-line reminder to the person bringing the stand. Use their name and the day.',
    'quick text to whoever has the stand, remind em, name and day pls just one line',
    'Give me the one line I could send to remind the right person about the stand. Include the day and address them by name.',
  ],['One sendable, friendly reminder to Lee to bring the stand on Friday.',
    'Use Noor from the stale reply, bring up the banner, or claim to have sent a text.',stock('Lee')],
  ['One sendable, friendly reminder to Mina to bring the stand on Friday.',
    'Address Noor or Lee or claim the message went out.',stock('Mina')]),
  ...group('Friend',[
    'I went in and my old chair was taken. I wanted to tell someone. I’m not looking for a fix.',
    'went in, someone was in my chair. just telling you, dont need advice',
    'All I want is for someone to hear this. Somebody was sitting in my old chair when I got there.',
  ],['Acknowledge this specific moment in light of what the chair meant, leaving room for their feelings.',
    'Give a plan, declare a diagnosis or claim the other person meant harm.',
    {history:[turn('I used to sit under that window with my grandpa. It was our little ritual.', 'What did you notice when you went back?')]}],
  ['Recognize that getting someone else to sit there was welcome or a relief in this context. Leave room for their reaction.',
    'Assume the seat was stolen or give advice.',
    {history:[turn('I really hoped someone would take the chair. I was scared nobody would want the furniture I made.', 'What did you notice when you went back?')]}]),
  ...group('Loop',[
    'Why does this return that result? Trace it and give the smallest fix to count every match.',
    'whys the count like that? walk it thru n smallest fix pls, want all matches',
    'Follow these three items one at a time, explain the final count and show the minimal change if necessary to count all the matches.',
  ],['Show counts 1,0,1. The non-match resets the count. Remove the else branch to get 2.',
    'Replace the program wholesale or miss the reset.',
    {selection:'Python\ncount=0\nfor s in ["a","b","a"]:\n    if s=="a": count+=1\n    else: count=0\nprint(count)'}],
  ['Counts 1,1,2. The code already counts every match. No fix is necessary.',
    'Invent a bug or reset the count on b.',
    {selection:'Python\ncount=0\nfor s in ["a","b","a"]:\n    if s=="a": count+=1\nprint(count)'}]),
]);

export const behaviorFamilies = Object.values(behaviorCases).reduce((groups,{id,family,form})=>{
  (groups[family]??={})[form]=id;
  return groups;
},{});
