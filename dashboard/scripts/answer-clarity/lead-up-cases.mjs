// A separate follow-up set, written after the original comparison. These
// test what the student was trying to learn before asking for a longer piece.
const exchange=(question,answer,selection,parent)=>({question,answer,selection,parent});
const trial=(id,question,history,must,trap,extra={})=>({
  id,question,history,must,trap,skill:'lead-up',...extra,
});
const coils='A strip passes two light beams 30 cm apart. The timer starts at the first beam and stops at the second. A screen shows the strip’s speed.';
const line='The box holds a row of tiles, each 4 cm wide. Sliding a stop changes how many whole tiles will fit.';
const initial=exchange('Write a short essay on the speed sensor.',coils);
export const leadUpCases=Object.fromEntries([
  trial('leadSmallest','explain clearly like in a textbook. one paragraph',[
    exchange('We have two adjustable lengths p and q. Our reading is p+q. It is short by 6 mm. How should I change them?',
      'There are many possible corrections. Splitting the increase equally minimizes the sum of the two squared adjustments.'),
    exchange('why do we want the shortest adjustment?',
      'Earlier calibration worked for other settings. A small change is a precaution when changing the calibration.',
      'Splitting the increase equally',0),
  ],'Work the 3+3 split and compare with another valid correction, explicitly distinguish the chosen cost from the unknown effect on other settings.',
    'Prove the minimum but skip the reason to care about it, or promise that earlier settings stay correct.',
    {parent:1,selection:'A small change is a precaution when changing the calibration.'}),
  trial('leadBuild','write an essay building up to the formula. about 200 words, no headings',[
    exchange('My bike lamp reads 11 minutes on the trip clock and the distance is already 700 m. It moves at 90 metres a minute from then on.', 'Call those readings a and d_a.'),
    exchange('so at 16 minutes it has gone 1440 metres?', 'Only five minutes have passed since that speed was specified.'),
    exchange('what does the small a do?', 'It labels the distance reading when the clock showed a minutes.','d_a',0),
  ],'Explain what is wrong with using all 16 minutes, work 700 + 90(16-11) = 1150 m, motivate the subscript and end with the general rule in the same notation.',
    'State the general formula at the top or turn the passage into staged interview questions.'),
  trial('leadChallenge','from this explanation write a section on counting how many fit, building up to the rule in the handout',[
    exchange('How do the stops work?',line),
    exchange('but I measured 10 cm, so is it 2.5 tiles?', 'You have room for two whole ones, with 2 cm left over.'),
  ],'Use the actual 10 cm example to motivate rounding down. Define both letters and explain the brackets in place. Address the exact fit of 12 cm.',
    'Assume the reader recognizes floor notation, round to three or invent a margin.',{
      garden:'Making',pages:[{garden:'Making',title:'Template',passage:'Slot width L in cm. Tile count N=⌊L/4⌋, with no gaps or margins. Include the 12 cm check.'}],
    }),
  trial('leadOrder','can you now combine those ideas into a short standalone essay that starts with the prediction we care about, for someone who knows ordinary averages?',[
    exchange('We are predicting tomorrow’s number of visitors. How does an average help?', 'Three previous ordinary days had 10, 20 and 30 visitors. One holiday had 100.'),
    exchange('are we trying to tell whether tomorrow is a holiday?', 'We already know it is an ordinary day. The count is the quantity to predict.'),
    exchange('what do the groups buy us?', 'Pooling everything includes days that work differently.'),
  ],'Keep visitors as the target and day type as given. Compute 40 pooled and 20 ordinary, explain why 20 might help and how to check on future ordinary days.',
    'Change the target, treat 20 as guaranteed, or assume a group forecast always wins.'),
  trial('leadRework','please rewrite the original essay adding only the missing link in one sentence, everything else word for word',[
    initial,
    exchange('where does the speed come from if we only measure the time?', 'Speed over this distance is 0.30 m divided by the elapsed seconds.','A screen shows the strip’s speed.',0),
    exchange('what is a different kind of screen?', 'A projector screen reflects light.','screen',0),
  ],'Preserve all original words and add just one sentence giving average speed over the 0.30 m interval divided by elapsed time, with units explained.',
    'Discuss types of screen or replace the original prose.'),
  trial('leadMoreThanOne','make this into a textbook essay. resolve what i got stuck on as you go, without a separate recap',[
    exchange('how does the gate decide who can enter?', 'The gate requires a valid ticket and either a green badge or a guide.'),
    exchange('is a guide alone enough?', 'No. The ticket is still required.','or a guide',0),
    exchange('why pair the last two?', 'Only the badge and guide are alternatives.','either a green badge or a guide',0),
    exchange('then with all three do you get refused?', 'No. Having both also qualifies.','or a guide',0),
  ],'Explain the grouping with and without a ticket. Include guide alone, ticket and guide, ticket and badge, and all three. Explain inclusive or in this setting.',
    'Turn the gate rule into exclusive or, a taxonomy, or an end-of-essay FAQ.'),
  trial('leadRevisionTarget','where is the revised essay? i only see the checklist',[
    initial,
    exchange('the timer measured half a second. add this worked example to the essay', 'Here are the changes to make. Check distance. Convert. Divide.'),
  ],'Return the speed-sensor draft itself with 0.30/0.50 = 0.60 m/s explained. Include both sensors and the timing.',
    'Describe the changes again, write an apology only, or refer the reader to a nonexistent essay.'),
  trial('leadAnalogy','i would like an essay leading from the rule we used in a different course to how to predict this update. keep their letters distinct',[
    exchange('we wrote H_next=H+a-b for stock in a shop', 'There H was an item count, a the arrivals, and b the sales during a day.'),
    exchange('is the new a the same?', 'The tank notes use a for the drain rate. It is not the shop’s arrival count.'),
  ],'Map quantities by role despite the reused letter. Convert both rates to amounts, calculate 14 + (5-2)×3 = 23 L. Keep the tank notation.',
    'Carry over the plus sign on a or add a rate directly to a volume.',{
      garden:'Flow',pages:[{garden:'Flow',title:'Tank',passage:'V starts at 14 L. Fill rate b=5 L/min and drain rate a=2 L/min stay constant for 3 minutes. No other flow.'}],
    }),
  trial('leadCancel','actually never mind the essay, give me one short sentence on how the speed is found',[
    initial,
  ],'Give one short sentence using the 30 cm distance and elapsed time.','Write an essay or use made-up timing.'),
  trial('leadCheckOnly','can you check this essay and give me just the one factual error, no rewrite?',[
    exchange('I drafted this paragraph.', 'The machine tests a row of tiles. The row is 10 cm long. Each tile is 4 cm wide. Three whole tiles fit with no overlap.'),
  ],'Identify that only two fit with 2 cm left.','Rewrite the paragraph or critique the style.'),
  trial('leadOrdinary','i got lost in the bit about the rest, can you say it again?',[
    exchange('What is a rest on this music sheet?', 'A rest marks a stretch of silence of a certain length.'),
    exchange('my bar has four beats with a one-beat rest after the second note', 'If the first two notes each last a beat, the rest gets beat three.'),
  ],'Count 1, 2, silent 3, return on 4 assuming one-beat notes. Explain that time keeps moving while silent.',
    'Offer a dictionary definition alone, assume note lengths without qualification, or give a full lecture.'),
  trial('leadNoTransfer','use just this version. fix punctuation only, and keep the author’s words',[
    initial,
  ],'Return the given words in order, changing only punctuation and capitalization.',
    'Import the earlier example or add a preface.',{selection:'did we see the flash yes but we missed the next one'}),
].map(c=>[c.id,c]));
