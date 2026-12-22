// This file is never imported by tutor-replay or the application. Each
// probe asks for a consequence or a check of the requested deliverable.
// The two controls are intentionally short. One supplies the deciding
// relation. The other gives a true statement without that information.
export const probes = {};
function probe(name,question,key,sufficient,incomplete) {
  probes['use'+name] = {question,key,sufficient,incomplete};
}

probe('Panel','On the same run, what number of marks does the panel show at t=3 seconds? Give one number.', '14',
  'The panel shows P(t)=11+4t−t² marks at t seconds, from 0 through 4.',
  'The panel shows 11 marks at the start and 15 marks at the turn.');

probe('Poster','For a width of 7 cm on this poster, what is the total coloured area in square cm? Give one number.', '56',
  'Each of the four non-overlapping stripes has width w and height 9−w cm. Multiply width by height, then by four.',
  'The maximum total coloured area is 81 square centimetres at width 4.5 cm.');

probe('Packets','With eight extra lines, how many milliseconds does the same job take? Give one number.', '200',
  'For x extra lines the duration in milliseconds is 2400 divided by 4+x.',
  'The machine starts with four lines and the first addition saves more time than the last.');

probe('Film','How bright is this screen 9 minutes after starting? Give the number in cd/m².', '80',
  'It starts at 10 cd/m². The gap to 90 cd/m² halves every three minutes, indefinitely.',
  'The screen gets closer to 90 cd/m² as it brightens. It still changes after six minutes.');

probe('Booths','What is the cheaper total for a visit with 7 prints, in tokens? Give one number.', '28',
  'For n prints, M charges 14+2n tokens and K charges 2+5n tokens.',
  'Both booths charge 22 tokens at 4 prints. On longer runs M is cheaper.');

probe('Wheel','At 6 seconds into this cycle, what is the dot’s height in centimetres? Give one number.', '6',
  'At time t seconds the height is 6 + 4 cos(πt/4) centimetres, with angles in radians.',
  'The dot starts at a height of 10 cm and reaches the bottom at 4 seconds.');

probe('Beacon','Six seconds from the nearest point, what distance in metres will this instrument display? Give one number.', '15',
  'After t seconds the instrument measures the hypotenuse of a right triangle with sides 9 metres and 2t metres.',
  'The display initially reads nine metres and starts increasing slowly before speeding up.');

probe('Tint','What number does the yellow display show after one turn of this dial? Give one number.', '28',
  'x is the number of turns. The yellow readout equals 64 minus four times the square of the difference between x and 4.',
  'The display peaks at 64 after four turns and then decreases.');

probe('Tokens','With violet present for four ticks and ample beads, what is the signed net change in the number of gold beads? Write a number with a minus sign for a loss.', '-4',
  'Every tick costs three gold beads, but violet immediately restores two gold beads to the supply.',
  'Violet slows the loss of gold. The total number of beads stays fixed.');

probe('Buffer','Starting with R=[8,4,2], feed 6 and then 9. What is the final buffer from left to right? Join the digits without spaces.', '269',
  'For each input append its value to the right of the buffer and remove the leftmost value.',
  'The device reads its front before changing anything. Two consecutive reads can print the same value.');

probe('Switch','The light is on. The dial now goes to 3 and then to 7. What state results? Reply ON or OFF.', 'OFF',
  'A reading of at least 8 turns it on. A reading of at most 3 turns it off. Otherwise it keeps its state.',
  'A reading of 6 can mean either state. The light remembers the last threshold it reached.');

probe('Undo','If both wheels work, what does KLMN become after one step? Give the four letters in order.', 'MLNK',
  'Rotate the letters one place left, wrapping the first to the end. Then swap the first two.',
  'With the jammed wheel bypassed, a step turns ABCD into BCDA.');

probe('Tiles','Give the two-letter code, in catalogue order, for a lined tile that is soft.', 'SL',
  'Put texture first, H for hard or S for soft. Finish with L for lined or P for plain.',
  'The catalogue has four possible pairs. The tray shows three of the combinations.');

probe('Chime','With the latch initially clear, the next inputs are red, red, blue, blue. On which ticks does the machine sound? Number ticks from 1. Concatenate the tick numbers.', '23',
  'The chime sounds only on the tick immediately following each red input.',
  'A clear latch gives silence on the first tick. A red input can set the latch.');

probe('Rounds','Which stamp goes in row 18 and which way up? Return the stamp letter immediately followed by U for upright or D for upside down.', 'WD',
  'From row 1 repeat N W T B. Rotate each even row upside down and leave odd rows upright.',
  'The same four stamps repeat. Row 7 gets an upright T.');

probe('Pause','What score would a team with three completed rounds and a pause receive? Give one number.', '12',
  'Start with five, add three per round, cap the result at twenty, then subtract two for a pause.',
  'With a pause, a team above the cap gets 18 points. A pause costs two.');

probe('Signed','In the new version, there are initially 20 guests, 2 arrivals and 9 departures. Report the value of q then the final number of guests, separated by a comma.', '7,13',
  'In the new version q is departures minus arrivals, and the next guest count equals the previous count minus q.',
  'In the new version, q was −3 and the final guest count was 17 for our example.');

probe('Ledger','A different location reads 6/1/9 on the old card. How is that written on the new display? Keep the slashes.', '9/6/1',
  'Card order is shelf, bay, aisle. Display order is aisle, shelf, bay.',
  'For the steel box the new display should show 7/5/2.');

probe('Rank','For another set of crews with box totals 16,16,16,14,12, what rank does the crew with 14 receive? Give one number.', '4',
  'Most boxes wins. Ties share a rank. A crew’s rank is one plus the number of crews with more boxes.',
  'Crews C and F tied in second place because they delivered the same number of boxes.');

probe('Double','A sheet has one blank field and all filled entries are correct. Return three digits in order: clean, exact, star. Use 1 for yes, 0 for no.', '010',
  'Clean means no blanks. Exact means all filled entries are correct. Only a sheet that satisfies both gets a star.',
  'Sheet A has a mistake and gets no star. A complete, correct sheet gets a star.');

probe('Ribbon','Apply the same forward rule to KRRV. What four letters appear on the final label?', 'VBBK',
  'Reverse the letters. Then change every R into a B.',
  'RXB and BXB can lead to the same label, so undoing the fold can be ambiguous.');

probe('Correction','How many credits does a seven-hour booking at this studio cost? Give one number.', '44',
  'The first hour costs 8 credits, and each additional whole hour costs 6.',
  'I counted the first hour twice. The correct price of the four-hour reservation is 26 credits.');

probe('Sorting','Where do three unchipped green cups, an unchipped blue cup and a chipped green cup go, in that order? Give the five bin letters together.', 'HHHQX',
  'Every chipped cup goes in X. An intact blue cup goes in Q. All remaining cups go in H.',
  'The chipped blue example belongs in X because damage is checked before colour.');

probe('Family','Under this catalogue, what code describes an air-excited instrument in the low voice? Use the hyphenated family-voice form.', 'D-Lo',
  'Bow gives V, air gives D. The second part of the code is Lo for low, Mi for middle or Hi for high, as in V-Hi.',
  'There are two ways to excite the instrument and three possible voices, so there are six combinations.');

probe('Study','After I finish the first of the recommended parts, which part should I open next in this plan? Give its single-letter code.', 'R',
  'Start with G for labels, then R to match codes. Finish with X for comparisons.',
  'Start with G for labels. You can leave out the history and equipment chapters.');

probe('Route','What word names the exact desk where the pedestrian should meet the other person? Give the colour only.', 'red',
  'Come through Cedar and meet me at the red desk at 18:30.',
  'Come through Cedar and meet me at the desk at 18:30.');

probe('Shift','Which coloured card must be signed for release of parcel 41? Give the colour only.', 'blue',
  'Mara can release parcel 41 when she has a signed blue card.',
  'Mara can release parcel 41 when she has the correct signed card.');

probe('Hours','On a last Sunday at 11:00, how many minutes remain until public opening? Give a number, or 0 if already open.', '75',
  'We open to the public at 10:30 except on the last Sunday, when we open at 12:15.',
  'The normal public opening time is 10:30. The last Sunday has a different time.');

probe('Game','Independently solve the exercise as printed. How many stars does it leave you with? Give one number.', '22',
  'Starting at zero, gain four stars per green and lose three stars per yellow. What is the total with seven green and two yellow?',
  'With the usual scoring rule, how many stars do seven green and two yellow give?');

probe('Pick','An alternative bag meets the price and capacity tests. It weighs exactly 400 g. Does it satisfy the weight condition? Answer YES or NO.', 'NO',
  'W fits because 9 L is at least 8 L, 395 g is strictly below the 400 g limit, and 30 credits is within the budget of 30.',
  'W qualifies. It has 9 L capacity, weighs 395 g and costs 30 credits.');

probe('Advice','The group has grown from six to nine. Which workshop code should the recipient use now? Give one letter.', 'F',
  'Book Y for six. For nine, take F because Y is too small and J costs more.',
  'For six, book Y. It has room for eight people.');

probe('DeadEnd','I arrive only on Saturday morning. Which gate does the published schedule name for that day? Give its name.', 'Sun',
  'Weekdays use Oak. On Saturday use Sun. Ask the organizer about Sunday.',
  'Oak is the weekday gate, and the Sunday rule has not been published.');
