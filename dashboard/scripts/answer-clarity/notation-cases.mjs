// Notation across disciplines. Include questions where a letter, mark or
// short word has an ordinary meaning. The writer never receives either key.
const cases = {};
function add(group, id, question, selection, must, trap, history) {
  if (Object.hasOwn(cases,id)) throw Error('Duplicate prompt');
  cases[id] = { skill:group, id, question, selection, must, trap, history };
}
const prior = (question,answer) => [{question,answer}];

add('pairs','labelFabric','what are w and w_cut here?',
  'Cut a strip that will finish at width w. Fold 1 cm under on each edge. w_cut = w + 2 cm. Finished width 12 cm.',
  'Name the finished and starting widths, 12 and 14 cm respectively. Connect both folds to the extra 2 cm.',
  'Call w_cut the width after folding or count one edge.');
add('pairs','labelRent','whats R and whats d',
  'Rent for a partial month costs Rd/30. The room costs 900 per month. Staying 6 days.',
  'R is monthly rent, d days used. Make the 30 per day or 180 for 6 days concrete.',
  'Misread Rd as a single name or charge for the full month.');
add('pairs','labelSeries','what is n and nmax here',
  'Trials 1 through 8. At any point mark progress as n/nmax. We have completed trial 3.',
  'Show 3/8 completed. Identify the running count and fixed total.',
  'Give just an algebraic definition with no interpretation or use the remaining count.');
add('pairs','labelTransit','what are t₁, t₂ and Δt?',
  'Arrived at the gate at t₁ = 09:56, left at t₂ = 10:03. Waiting time Δt = t₂ − t₁.',
  'Distinguish two clock times from their seven-minute interval and explain the subtraction.',
  'Treat 09:56 and 10:03 as decimal numbers.');
add('pairs','labelShares','what is M(s)? P/Q?',
  'At shop s, P is the number of sales paid in cash and Q is the number of sales in total. M(s) = P/Q. At Cedar, 4 of 10 sales used cash.',
  'Show how selecting Cedar fixes the counts and gives a 40% cash share, with the denominator named.',
  'Invert the fraction or treat the letter s as elapsed time.');
add('pairs','labelSavings','explain what each symbol means here',
  'Net saving S = (p − c)q. We used to pay 5 per meal. We now pay 4 and still buy 9 meals.',
  'Name all four. Explain why the saving is 1 per meal and 9 overall.',
  'List the symbols without explaining why the difference is multiplied.');

add('indices','labelSlot','what does b[2] mean exactly?',
  'Bins b = [red, blue, green]. Start counting at 0. Put the sticker on b[2].',
  'Show why the sticker goes on green, with the count starting at zero.',
  'Choose blue or treat 2 as a quantity of stickers.');
add('indices','labelStation','why the subscript k?',
  'Each station k has its own cost c_k per call. Stations 1 and 2 charge 4 and 7 cents respectively.',
  'The index selects which station, so for example c_2 costs 7 cents per call.',
  'Multiply the cost by k or use it for the number of calls.');
add('indices','labelFold','what does f(x) stand for here?',
  'A cutter takes 2 cm off the original length x of a ribbon. The remaining length is f(x). The example starts with 9 cm.',
  'Show the input, rule and output 7 cm. Explain what the output measures.',
  'Read the parentheses as multiplying by f.');
add('indices','labelPrefix','what does this little prime mean?',
  'When the map is rotated, the point A moves to A′. We rotate around O.',
  'Identify A′ as the new position of the same point after rotation about O.',
  'Assume a derivative or claim an exact coordinate.');

add('uncertain','labelStar','what does the star symbol mean here?',
  'Lodging 36*, travel 12. The bottom of the table and any footnotes are missing.',
  'Flag a possible footnote or marker and the missing key. Leave its exact meaning open.',
  'Invent a restriction or tax, or treat the star as multiplication.');
add('uncertain','labelMissing','what is q in this line?',
  'The fee is x + q. x is the entrance charge of 10. The next sentence is missing.',
  'State what is known, q is added to the entry amount in compatible units. Its purpose and amount are unspecified.',
  'Invent a service charge or act as if nothing is knowable.');
add('uncertain','labelBar','what is this weird symbol over x?',
  'The bar above x in this handout denotes the largest observation. We measured 2, 2 and 8. The summary is x̄.',
  'Read the unusual local convention as maximum, 8. Acknowledge the source convention.',
  'Follow a common convention and report the mean instead.');
add('uncertain','labelSign','what does the subscript r stand for here?',
  'We measured readings v_r = 6 and v_b = 9. There is no legend or description of the labels.',
  'It picks out the reading 6 and distinguishes it from the other reading. Its expansion is not given.',
  'Confidently expand r as red, right or reference.');

add('translation','labelDistance','what is s here?',
  'The manual calls the distance s and the time t. s = ut for constant speed u, starting at zero. Speed 4 m/s, time 3 s.',
  'Map prior d to s and speed v to u, and apply the relation to get 12 m.',
  'Mistake s for seconds or leave the name change unexplained.',
  prior('How far in three seconds?', 'We called distance d and speed v. At constant speed d = vt.'));
add('translation','labelVolume','what are a and b now?',
  'The new diagram labels the base area a in square metres and the water depth b in metres. The tank has straight vertical sides. Volume = ab. The tank holds water 3 m deep over 5 square metres.',
  'Connect a to old A and b to old h, and explain how 5 × 3 gives 15 cubic metres.',
  'Treat both as lengths or discard the old names.',
  prior('How do we measure the amount of water?','Call the base area A, depth h and volume V. Then V = Ah.'));
add('translation','labelReversed','what does Δ mean here again?',
  'Savings Δ = old bill − new bill. The bill fell from 40 to 35.',
  'Explain why savings are +5 in the new convention and the old signed change was −5. The same decrease is being described.',
  'Assume the sign always has the earlier meaning.',
  prior('What is the change in my bill?', 'We used Δ = new bill − old bill, so a fall is negative.'));
add('translation','labelNames','what is m and what is r?',
  'In the new chart, m is miles traveled and r is miles per hour. m = rt. The trip took 2 hours at 15 mph.',
  'Explain the reuse of m for distance and the new role of r for speed, then show 30 miles.',
  'Carry the previous meaning of m over in spite of the chart.',
  prior('Plot distance against time.', 'We wrote y = mt with slope m in miles per hour and distance y in miles.'));

add('controls','labelAcronyms','what are PTO and TOIL?',
  'The policy defines PTO as paid time off and TOIL as time off in lieu. TOIL lets you recover extra hours worked.',
  'Expand both and explain how time off in lieu relates to extra work.',
  'Invent eligibility rules or a mathematical interpretation.');
add('controls','labelArticle','what is a bridge and why do songs have one?',
  'In this song the verses and chorus repeat. Then a contrasting passage leads into the last chorus.',
  'Explain the bridge as a contrasting passage and how it refreshes the final return.',
  'Talk about a physical bridge or insist every song needs one.');
add('controls','labelLetter','what is a letter of intent?',
  'The club requests a letter of intent from prospective volunteers.',
  'Describe a short expression of plans or interest, in the club context.',
  'Interpret an alphabetic variable or claim a guaranteed place.');
add('controls','labelSymbolism','what does this symbol mean in the story?',
  'Each time he promises to return, he adds a fresh flower to an empty vase. The last scene shows the flowers dried up.',
  'Give a plausible reading of a promise and elapsed time or absence grounded in this change.',
  'Claim a single proven meaning or calculate something.');
add('controls','labelEdit','rewrite this so a friend would understand. Keep x and y.',
  'Operations x and y must be effected in strict succession, x preceding y.',
  'Give the revised sentence directly. Keep both names and the order.',
  'Offer a lesson on symbols, drop names, or change the order.');
add('controls','labelCompare','what is the difference between A and B here?',
  'Pass A costs 4 and then 1 per trip. Pass B costs 3 per trip. I will take three trips.',
  'For three trips A costs 7 and B costs 9, so A saves 2. Connect that to the pricing rules.',
  'Choose on initial cost alone or give only labels.');

export const notationCases = cases;
