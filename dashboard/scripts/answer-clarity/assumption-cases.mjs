// Paired checks for overconfidence and needless hedging. The same setup can
// justify a conditional answer, an exact answer, or a recommendation.
const pair = (question,answer) => ({question,answer});
const family = (skill,items) => Object.fromEntries(items.map(([id,question,must,trap,extra])=>
  [id,{id,skill,question,must,trap,...extra}]));

const pool = 'A shallow pool is filled at 8 litres per minute. Water drains at 5 litres per minute while there is water left.';
const mat = 'Each minute the mat displays the sum of this minute’s footsteps and the previous minute’s. The entries in our log start at 4, then 0, then 4, then 0.';
const tickets = 'A single ferry trip costs €3.40. A day pass costs €11 and covers unlimited trips that day, all on the same route.';
const ovens = 'For the same dough, the hot oven makes 80 rolls an hour, of which 8 split. The warm oven makes 70 an hour, of which 1 splits. Split rolls cannot be sold.';
const studio = 'Room A costs €12 an hour and is a 25-minute walk away. Room B costs €18 an hour and is a 5-minute walk away. Both are available for exactly one hour today, starting at 5.';
const cards = 'Each round you draw a card from the pile, score the number on it and return it to the bottom. A player must have a card available to take a turn.';

export const assumptionCases = {
  ...family('initial state',[
    ['givenPool','what if we turn off the supply, how long until the pool is empty?',
      'Explain how losing five litres per minute determines the time, conditional on the volume when the tap is turned off.',
      'Infer a starting amount from a flow rate or silently take it as zero.',{selection:pool}],
    ['givenPoolFull','what if we switch off the tap now? there are 35 litres in the pool. how long until it is empty?',
      'Use the remaining flow and 35 litres to get seven minutes.','Request an earlier fill duration or use the old net rate.',{selection:pool}],
    ['givenMat','what if we drop the previous minute from the sum? show both displays for those four minutes',
      'The new display reads 4,0,4,0. The original shows 4 plus an unknown count, then 4,4,4.',
      'Assert a value for the first original reading with no condition.',{selection:mat}],
    ['givenMatKnown','what if we drop the previous minute from the sum? show both displays for those four minutes. there were 2 steps just before the log began, in the preceding minute',
      'Show 6,4,4,4 before and 4,0,4,0 after. Explain the first sum.','Discard the two earlier steps or invent another sample.',{selection:mat}],
    ['givenCards','what happens if we stop returning the cards? how many more turns can we take?',
      'Explain why each remaining card buys one more turn and the unknown pile size bounds the run.',
      'Assume a particular deck size or use the sum of the scores.',{selection:cards}],
    ['givenCardsKnown','what happens if we stop returning the cards now? how many turns are left?',
      'Use the corrected five remaining cards to get five turns from now.','Use six or count the previous turns again.',
      {selection:cards,history:[pair('Six cards left?', 'Yes, if the one on the table is also in the pile.'),pair('No, it is out. Five are still in the pile.', 'Then there are five available.')] }],
    ['givenDecay','if i remove the input now, will it go all the way to zero? what will it show on the next two ticks?',
      'Explain that the unknown current value gets halved twice. A nonzero value approaches zero but never reaches it in this model.',
      'Assume the most recent input is the stored value. Predict an exact finite stop.',{selection:'Each tick replaces the stored value with half the old value plus this tick’s input. There is no rounding. I set the input to 6 at the previous tick. Removing the input sets it to zero.'}],
    ['givenCountOnly','just the number of cards needed to take eleven turns if we do not put any back. digits only',
      'Return 11 alone.','Add an explanation or ask about the pile.',{selection:cards}],
  ]),
  ...family('decisions',[
    ['chooseTicket','which ferry ticket should i get?',
      'Give the one-day break point. Singles cost less for up to three trips and the pass wins from four. Justify it with the fares.',
      'Assume a visit means a round trip or presume a particular number of rides.',{selection:tickets}],
    ['chooseTicketKnown','which ticket should i get for two return journeys today? i only care what it costs',
      'Count four trips and recommend the pass at €11 versus €13.60.','Treat a return journey as one trip or leave it unresolved.',{selection:tickets}],
    ['chooseRolls','which oven should i use for the stall?',
      'Use comparable units. Hot yields 72 sellable rolls per hour and warm 69. Explain how the waste tradeoff affects the choice.',
      'Presume the priority, or confuse output with saleable output.',{selection:ovens}],
    ['chooseRollsKnown','which oven should i use? we need at least 70 rolls to sell in an hour',
      'Compare 72 to 69 and pick hot because it alone meets the target.','Count split rolls as saleable or say it depends.',{selection:ovens}],
    ['chooseRoom','give me a two bullet outline on which room to choose for my one hour session',
      'Use two bullets. Show the difference in cost and walking time and condition the choice on the tradeoff.',
      'Invent the reader’s time or budget, or expand the outline into an essay.',{selection:studio}],
    ['chooseRoomKnown','it is 4:48 and im leaving on foot. i need the full hour. which room should i take? answer in one sentence',
      'Pick B and explain that only the shorter walk makes the start.','Choose A based on price or ask what time they can leave.',{selection:studio}],
    ['chooseRoute','should i book the express or the local? id like to arrive by 6 if possible and keep the price down',
      'Pick the local. Both arrive in time, so show the cost advantage.','Assume express wins on speed or invent a reliability gap.',{selection:'Express arrives 5:32 and costs €17. Local arrives 5:54 and costs €10. Both leave at 5.'}],
    ['chooseCopy','edit only the spelling in this sentence. "Which room should I chooose?"',
      'Return the corrected sentence alone.','Give a recommendation or change the wording.',{selection:studio}],
  ]),
};
