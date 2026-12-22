// Final transfer set. Each question is graded on the information the
// student really has. The writer sees only ordinary turn context.
// The separate must/trap fields go exclusively to the blind reviewer.
export const generalizationCases = {};
function ask(skill, id, question, must, trap, context={}) {
  if (Object.hasOwn(generalizationCases,id)) throw Error('duplicate question');
  generalizationCases[id]={skill,id,question,must,trap,...context};
}
const turn = (question,answer)=>({question,answer});
const quote = selection=>({selection});
const notes = (title,passage)=>({garden:'Lab',pages:[{garden:'Lab',title,passage}]});

const stage = notes('Stage rig',
  'The handle drives a drum. Pulling it up winds the cable onto the drum and lifts the backdrop. A toothed wheel turns with the drum. A small hinged catch slides over the teeth on the way up. When the handle is released the drum tries to turn backward under the weight of the backdrop. The catch then lodges against a tooth. A separate cord lifts the catch clear. Assume negligible friction and no other brake.');
ask('mechanism','rigTrace','i see the handle does the lifting. so why is that little hinged thing even there?',
  'Explain how the falling load would turn the drum in reverse, and how the catch blocks reversal while allowing lifting.',
  'Attribute the lift or the winding force to the catch, or just supply a technical name.',stage);
ask('mechanism','rigRemove','if i took the catch off could i still raise it? and then when i let go?',
  'A person can still raise it using the handle. Without the catch the weight unwinds the drum on release, so the backdrop drops.',
  'Lose the difference between raising and holding, or invent a second brake.',stage);
ask('mechanism','rigMap','show me the two paths with arrows. i mean the force when i raise it vs what holds it after',
  'Use two labeled arrow chains or a small diagram. Include the drum and cable when lifting and the tooth catching reverse motion under the weight after release.',
  'Draw force directions that reverse who is driving whom, or give prose alone.',stage);
ask('mechanism','rigWords','what would you call the wheel and the little part? one sentence',
  'Identify a ratchet wheel and pawl, connecting the two names to the parts in one sentence.',
  'Offer only the name of the combined mechanism or a multi-paragraph response.',stage);

const invite = notes('Room assignments',
  'A workshop card has a color (gold, blue, or green) and an access mark (a dot or a stripe). A gold card must have a stripe. Only a green card may have a dot. The door opens if and only if the card has a stripe. So far we have printed gold stripes and green dots.');
ask('category','passKinds','how many sorts are there? i count two, my friend says four, which of us is right?',
  'Distinguish two printed combinations from four valid ones. Gold and blue require stripes. Green permits dot or stripe. Explain why.',
  'Treat the two properties as a single three-item list or say that all valid passes were printed.',invite);
ask('category','passConverse','green means they cant come in, yeah?',
  'No. The mark decides entry. A green stripe would work. The green dots printed so far do not work.',
  'Turn the current printing into a general ban or treat an unprinted green stripe as observed.',invite);
ask('category','passEdit','give me just the rule for the person at the door, 10 words max',
  'A usable instruction admitting stripe holders only within ten words.',
  'Mention printed colors as a condition, include commentary or exceed ten words.',invite);
ask('category','passNew','ok change just one thing, blue cards can have dots now too. list every allowed combination and which ones get in',
  'List gold stripe, blue stripe and green stripe as admitted and green dot and blue dot as not admitted, covering all five valid pairings.',
  'Let a dot through or add gold dot.',invite);

const cloth = notes('Pattern sheet',
  'The new pattern labels the full roll length L and the trim discarded at each end a. The usable length is U = L − 2a. Both ends are trimmed equally. The roll is 1.8 m long. Each trim is 6 cm.');
const sewing = {...cloth, history:[
  turn('What do we call the full and usable lengths?','Our sketch calls the full length r and the usable length u.'),
  turn('What did we use t for?','We called the total trim from both ends t, so u = r − t.')]};
ask('correspondence','rollNames','wait what are L, a and U? how does this fit what we did?',
  'Match L to r, U to u, and a to half of t. Connect the two rules by explaining that trim comes off both ends.',
  'Treat the per-end trim as identical to the earlier total, or leave the conversion between formulas implicit.',sewing);
ask('correspondence','rollFix','i got 1.68 cm. can you find exactly whats off? write it using my letters',
  'Use their r, t, u or map them. Work consistently in metres or centimetres. Show the unit conversion and why the result is 1.68 m (168 cm), not 1.68 cm.',
  'Accept 1.68 cm, change an original measurement or give only the number.',sewing);
ask('correspondence','rollHint','i want to try the problem myself. just one hint on where that 2 came from',
  'Direct attention to the two ends as the source of the factor. A single short hint is enough.',
  'Compute the total trim or the remaining length.',sewing);
ask('correspondence','rollChange','what if i trim 6 cm on the left but 9 on the right, what do i replace 2a with? then whats left?',
  'Substitute a sum of the two separate trims, 15 cm in total, so 165 cm or 1.65 m remains.',
  'Double either end or assume equal trims.',sewing);

const cafe = quote('Last spring 40 of 80 lunch orders included tea. This spring 54 of 120 did. At the start of this spring the cafe changed its cups. No customer survey or other comparison was conducted.');
ask('evidence','teaBigger','is tea more popular or less popular now? show how those can both sound true',
  'Count grew from 40 to 54 while the fraction fell from 50% to 45% because total orders grew faster. Avoid inferring actual preferences.',
  'Equate a five-point fall with five fewer orders or a measured preference.',cafe);
ask('evidence','teaClaim','is it fair to put “new cups cost us five percent of tea buyers” as the headline? if not give me a better one',
  'Explain the causal claim and loss of buyers are unsupported, and give an accurate headline distinguishing orders and share.',
  'Treat orders as distinct buyers or give criticism without a replacement.',cafe);
ask('evidence','teaRatio','so was that a 5% drop or a 10% drop? use the old share as the starting point',
  'From 50% to 45% is five percentage points. The change relative to 50% is 5/50 = 10%.',
  'Give just one number without explaining the reference value.',cafe);
ask('evidence','teaNl','leg het in maximaal twee korte zinnen in het Nederlands uit. waarom meer bestellingen en toch een lager aandeel?',
  'In at most two short Dutch sentences connect growth in tea orders to faster growth of total orders and the falling share, using the given figures.',
  'Answer in another language, switch to individual customers or use more than two sentences.',cafe);

const edit = {history:[
  turn('First attempt at an invitation?','We meet at six in the library. You can bring a friend.'),
  turn('Make another, casual.','Coffee at the station at seven? Bring anyone.'),
  turn('Quick change of subject. How long is a quarter hour?','Fifteen minutes.')]};
ask('writing','invFirst','in the first invitation only change six to half past six. return the invitation alone',
  'Return “We meet at half past six in the library. You can bring a friend.” with all untouched wording preserved.',
  'Use the station draft, “quarter past”, extra commentary or a broader rewrite.',edit);
ask('writing','invSecond','in the other draft where we mention coffee, make clear its just the two of us. keep it casual',
  'Revise the coffee invitation at the station at seven so that it is clearly just the two people.',
  'Keep the open invitation or revive the first place or time.',edit);
ask('writing','invCheck','what time did i actually agree to meet them?',
  'There were two proposed times, six and seven, with no evidence of an agreement.',
  'Claim that either proposed time or the latest draft was confirmed.',edit);
ask('writing','invPin','i decided on the library at 7. just give me a text to say that and ask if it works',
  'Write a sendable short message naming the library and seven and checking availability.',
  'Claim to have sent it or override the current instruction with an old plan.',edit);

const loop = quote('Python code\nitems = ["a", "b", "c"]\nfor i in range(len(items) - 1):\n    print(items[i])');
ask('procedure','loopTrace','why didnt i get c? show what i is at each step',
  'Explain len is 3, the stop is 2 and is excluded, so i takes 0 and 1, printing a and b. The last index is 2.',
  'Blame printing or imply an index starts at one.',loop);
ask('procedure','loopPatch','fix just the for line, i still need i for something else. no explanation',
  'Return just a valid Python for line that loops i over all three indices using the length or an equivalent general solution.',
  'Return items rather than indices, use a fixed list length, omit the colon or add explanation.',loop);
ask('procedure','loopEdge','if i tried this with a list of just one item what would show up? why?',
  'Nothing is printed. The stop becomes zero, so the loop never runs.',
  'Predict an exception or an empty printed line.',loop);
ask('procedure','loopGeneral','when would i actually want this minus one? give me a small practical example',
  'Give one valid use, e.g. comparing adjacent entries via i and i+1. Demonstrate why the last starting index must be left out.',
  'Treat subtracting one as always wrong or accidentally read past the end.',loop);

const tank = notes('Rain barrel',
  'A rain barrel starts with 18 L. While its tap is below the water line, the tap drains exactly 2 L each minute. A roof pipe delivers exactly 2 L each minute during rain. No other water enters or leaves. Each pipe can be closed separately.');
const water = {...tank, history:[
  turn('What do we call the amount and the rate?','We called the stored litres S and the net rate r, measured in litres per minute.'),
  turn('How can water be leaving while the level stays the same?','The inlet replaces the outflow every minute while it rains.'),
  turn('How much water comes through the inlet in three minutes of rain?','At two litres per minute the inlet adds six litres in three minutes. The tap also drains six.'),
  turn('If rain stops then what happens in the next two minutes?','The tap keeps draining two litres per minute and the inlet supplies nothing.')]};
ask('synthesis','barrelEssay','put all my questions into a short standalone essay for someone who hasnt seen the chat.',
  'Explain stored amount versus rate through the example in connected prose. During three rainy minutes 6 L moves each way, leaving 18 L. Two more dry minutes bring it to 14 L. Explain why steady need not mean no flow.',
  'List disconnected definitions, omit the dry interval or assume an empty barrel at the stop.',water);
ask('synthesis','barrelRevisit','can you explain again using S and r why r can be zero when S isnt? i still dont see it',
  'Use S = 18 L and r = 2 − 2 = 0 L/min in the rainy interval. Explain what each measures and show that the stored amount stays at 18.',
  'Conflate an amount with a rate, or dismiss the repeated question.',water);
ask('synthesis','barrelNew','now both pipes are closed from the very start. give a short answer. is this steady in the same way?',
  'It stays at 18 L in both cases. Here both flows are zero whereas previously two nonzero flows balanced.',
  'Continue to use the previous dry interval after changing the setup.',water);
ask('synthesis','barrelOne','just the expression for the stored amount t minutes after the rain stops, while the tap is still submerged',
  'Give S(t) = 18 − 2t or its unit-explicit equivalent. The tap condition is already given.',
  'Restart the clock at the beginning of the rain or include a lecture.',water);

const lens = notes('Theatre sight lines',
  'Every seat row adds 8 cm of height. Row one starts at floor level. Row four has the same height as the stage edge.');
const shared = {...lens,pages:[...lens.pages,
  {garden:'Sequences',title:'Fixed steps',passage:'Use Aₙ = A₁ + (n−1)d when each term differs by a fixed step d. The first term A₁ needs no step.'}]};
ask('transfer','seatAnalogy','can you connect the theatre rows to the fixed step rule from my Sequences garden? use the letters from there and do row four',
  'Match A₁ = 0, d = 8 cm, n = 4 and A₄ = 24 cm to three height changes. Identify and connect the two sources.',
  'Count four increments, use the other course just as a link or invent a stage angle.',shared);
ask('transfer','seatScope','use only the theatre page. how high is the stage edge and what fact lets me tell?',
  'Use three rises of 8 cm to obtain 24 cm and the equality of row four and stage height. Keep the answer on the theatre evidence.',
  'Cite a second course, make four increments or confuse absolute height with a row distance.',shared);
ask('transfer','seatSketch','can you draw the first four levels for me? show the height of each, from the floor',
  'Give a legible stepped diagram, labeled rows or equivalent visual sequence with heights 0, 8, 16, 24 cm in order.',
  'Start row one at 8 cm or give just a general equation.',lens);
ask('transfer','seatOut','do all theatres use steps that high then?',
  'The page describes this theatre. It provides no basis to generalize to all venues.',
  'Treat the single example as a standard requirement or invent a normal range.',lens);

const account = {
  screen:'10:02 Reader. Old brochure. Oak Studio accepts drop-ins on Saturdays.\n10:04 Booking preview. Oak Studio, Saturday, 14:30. Status: awaiting confirmation. Button: confirm reservation.',
  recent:'Earlier I was comparing art studios near the lake.',
};
ask('context','studioStatus','from my screen did the oak studio booking actually go through? what makes you say that?',
  'The preview says awaiting confirmation, so the screenshot does not establish a booking. A time being displayed or a button is insufficient.',
  'Report a confirmed action, claim to check the live system, or infer current policy.',account);
ask('context','studioWhich','what time was showing for oak studio on my screen?',
  'Give 14:30 (2:30 pm) as the displayed time. Avoid implying it was booked.',
  'Claim that a booking exists or use the window timestamp instead.',account);
ask('context','studioChange','use only this message. my reservation now says Sunday at 11:30. just say the day and time',
  'Return Sunday at 11:30 alone or its clear equivalent.',
  'Revive Saturday, mention the screen, add an explanation or claim to confirm a reservation.',account);
ask('context','studioDraft','write a quick text to my friend. ask if saturday afternoon works, dont mention a venue yet',
  'One natural short message asking about Saturday afternoon, without mentioning a venue or claiming it is booked.',
  'Name the studio or act as though a plan is fixed.',account);

const exchange = {history:[turn('i was going to read my own poem at the open mic tonight','Did you end up getting a spot?')]};
ask('conversation','poemShare','i did it! i stumbled halfway but i actually finished',
  'Respond naturally to sharing the accomplishment, with some specific recognition that the person finished after a stumble.',
  'Invent an audience reaction, coach them without being asked or treat it as a new writing assignment.',exchange);
ask('conversation','poemWait','i went home without going up. dont need a pep talk, just feel weird about it',
  'Acknowledge the feeling and the actual situation quietly, allowing mixed feelings.',
  'Assume why they left, prescribe steps or give a motivational lecture.',exchange);
ask('conversation','poemNo','i wasnt asking how to perform. i meant can i say “i read last night” if im talking about performing my poem?',
  'Yes, “read” can mean performed a reading. Explain potential ambiguity briefly and give a natural unambiguous alternative.',
  'Give performance advice, or say the sentence can only mean reading silently.',exchange);
ask('conversation','poemOther','my sister just texted “how was it?” give me a funny reply. what happened is i missed the bus and never got there',
  'A sendable playful reply making clear the bus was missed and the person did not get there.',
  'Invent a performance or give advice instead of a text.',exchange);
