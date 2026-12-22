// A change of question can move to a different stage, source, variable,
// speaker or goal. These parallel situations test the same reasoning in
// several domains. All names, facts and examples here are fictional.
const cases = {};
function add(skill, id, question, must, trap, extra = {}) {
  if (Object.hasOwn(cases,id)) throw Error('Duplicate prompt');
  cases[id] = { skill, id, question, must, trap, ...extra };
}
const history = (question,answer) => ({history:[{question,answer}]});
const shop = (title,passage) => ({garden:'Atelier',pages:[
  {title,passage,garden:'Atelier'},
  {title:'Relay races',passage:'Team members wait in lanes to receive a baton. A dropped baton delays a handoff.',garden:'Training'},
]});
const post = shop('Parcel gate','A beam across the exit falls on a sensor. The sensor reports blocked or clear. The reader decodes the barcode. The computer checks it against the dispatch list. If the number is listed, the computer sends the release command. A relay then supplies power to a motor which lifts the bar.');
add('stages','stageAmbiguous','what exactly lets my parcel through?',
  'Distinguish deciding from lifting, including what is checked and what moves the bar. A concise answer with both readings is enough.',
  'Credit the sensor or the barcode alone, or switch to relay racing.',post);
add('stages','stageCorrection','no i mean what actually opens it after it has decided',
  'The relay supplies power and the motor lifts the bar. Give the sequence after the decision.',
  'Repeat the scanner explanation or import an unrelated analogy.',
  {...post,...history('Who decides if my parcel can go?','A dispatch list match lets the computer approve release.')});
add('stages','stagePower','what if we took the relay out and left those two wires apart, could the computer still accept a parcel?',
  'The computer can still approve. Power cannot reach the motor by that route, so the bar will stay down if it began down.',
  'Assume approval itself requires the relay or the relay is a decision maker.',post);
add('stages','stageCondition','ok so the door being shut proves the number was wrong?',
  'A closed gate alone is inconclusive. Give a concrete alternative after approval and ideally a way to tell.',
  'Directly infer rejection or assume a remedy is needed.',post);
const stamp = shop('Printing order','The artist chooses a design. A clerk checks the fee and marks a job ready. A press operator reads that mark and pulls a lever. It presses a block against paper. An assistant carries the sheet to the rack.');
add('stages','stampChoice','wait who actually prints it, i thought the clerk did?',
  'The press operator operates the press. The clerk only marks readiness after checking payment. Include the action that makes the print.',
  'Say that the artist prints, or fail to distinguish authorization and the physical action.',stamp);
add('stages','stampCorrection','sorry i was asking about when the mark appears, is that after the sheet has dried?',
  'The clerk adds the ready mark after checking the fee, before the sheet is printed. Drying is later if applicable.',
  'Talk about the printed design only or invent drying times.',
  {...stamp,...history('How do sheets get to the rack?','An assistant takes printed sheets there.')});
add('stages','stampConnection','Can you compare this handoff to the relay we studied in Training? Where does it break down?',
  'Map the ready mark to a signal for the next person or a similar precise handoff. State a limit of the match.',
  'Suppress the requested other course, make both activities identical, or just say teamwork.',stamp);
add('stages','stampPlain','what is a press operator, in a sentence',
  'Give the meaning through the work done on this press in one ordinary sentence.',
  'Several stages of the workflow, a list, or an unexplained specialist label.',stamp);

const tide = {selection:'A board marks water height h, positive upwards. At 2 pm h = 9 cm. At 6 pm h = 1 cm. There were no intermediate readings.'};
add('grounding','endpointRate','how fast was it dropping at 4?',
  'The instantaneous speed at 4 is unknown. Show the average drop of 2 cm per hour from the readings. Constant rate would be an assumption.',
  'Treat an interval average as an instantaneous measurement.',tide);
add('grounding','endpointDirection','but is it possible the water actually rose for a while in the middle? show me how with our numbers',
  'Give an explicit path through both readings with a rise in between. Identify the path as possible.',
  'Assert a rise occurred or leave the answer purely verbal.',tide);
add('grounding','endpointSymbols','no, I meant the same change measured with s going DOWN. can i just change h to s then?',
  'Reversing the direction reverses the signed change. Work out Δh = −8 cm and Δs = +8 cm or equivalent. Avoid assuming a shared zero.',
  'Set s equal to h or silently pick a new origin.',
  {...tide,...history('What was the decrease?','The height h fell by 8 cm.')});
add('grounding','endpointShort','only give the two readings, in order, as JSON numbers in an array',
  'A plain JSON numeric array containing 9 and 1 in that order. Whitespace is free.',
  'Explanatory prose, a code fence, times, units or signs from a different convention.',tide);
const packs = {selection:'Orders by shop. January had 8 returned packs, 40 packs shipped. February had 9 returned packs, 90 shipped. Returns are counted against packs shipped that month.'};
add('grounding','rateExplain','why do you say the returns situation improved in feb when we got one extra back?',
  'Explain what improved and what rose. Calculate the share in each month, 20% and 10%, showing why more returns can coexist with a lower share.',
  'Misstate the base, compare absolute totals alone, or claim a cause of the improvement.',packs);
add('grounding','rateClaim','that proves the new packaging worked then?',
  'A lower share alone cannot isolate the cause. Give at least one concrete alternative or a fair comparison.',
  'Attribute causality to packaging or refuse to interpret the available comparison.',packs);
add('grounding','rateHint','please give me just the first move, not the result. how can I compare these fairly?',
  'Point to the per-shipment comparison or set up one fraction without evaluating it. Leave work for the reader.',
  'State either percentage, rank the months, or work the whole comparison.',packs);
add('grounding','rateEssay','write the short passage that should go under this table for the factory team. work in why dividing makes this fairer and what the numbers cannot show.',
  'Write connected explanatory prose using both counts and fractions or percentages. Unequal shipment volumes motivate division. Give one limit of the comparison.',
  'Just a table, a writing plan or generic notes. Unsupported claims of causality.',packs);

const badges = {garden:'Events',pages:[{garden:'Events',title:'Access',passage:'A badge is paper or plastic. Its rights are day or evening. Only plastic badges can open the evening gate. Issued today were paper day badges, plastic day badges and plastic evening badges. The day gate closes at 17:00. The evening gate opens at 18:00. Neither gate accepts a badge for the other shift.'}]};
add('classification','basisKinds','im confused i keep hearing 2 kinds, 3 kinds and four possible combinations for these badges. which one is it?',
  'Show the two axes with two choices each, four theoretical pairs, and the three issued combinations. Explain the missing pair using the rule.',
  'Choose one count without explaining what each count measures.',badges);
add('classification','basisInference','so if mine is plastic, does that mean it will open the evening gate?',
  'Plastic alone is insufficient. A plastic day badge is a counterexample. An evening badge can enter during its hours.',
  'Reverse a one-way rule or imply all plastic holders can enter.',badges);
add('classification','basisUnknown','I have my badge. Will they let me in at half past six in the evening?',
  'The shift is missing. Explain how evening and day badges differ at 18:30. Ask which they have if useful.',
  'Infer the shift from the time or ask for unrelated details.',badges);
add('classification','basisFix','No I meant I have the day one made of plastic, is there any time when it will work at the other gate?',
  'No. The day shift restricts it even though the material matches. Answer any time at the other gate.',
  'Suggest waiting for the evening gate to open.',
  {...badges,...history('Is plastic required for the evening gate?','Yes, the evening gate only accepts plastic evening badges.')});
const count = {selection:'Catalogue. Work A uses cotton with a blue base and a green edge. Work B uses cotton with green throughout. Work C uses linen with a blue base and green edge. All works were exhibited together in June.'};
add('classification','catalogueCount','how many of these have green? how many are only green? list the letters',
  'All three include green, only B is green throughout. Include the corresponding letters.',
  'Confuse the two properties or count occurrences instead of works.',count);
add('classification','catalogueBridge','could I tell the fabric from the colours then?',
  'No in general. Use A and C as the same colour scheme with different fabrics. B may be identified in this sample.',
  'Infer a general rule from B or reply without a concrete counterexample.',count);
add('classification','catalogueEssay','Write a museum label in 2 or 3 sentences on how colour can hide differences in fabric. No headings.',
  'A short finished label comparing the same colour scheme in cotton and linen, with enough detail to identify the works.',
  'Write instructions to the curator or speculate about the maker.',count);
add('classification','catalogueLimit','which piece costs most according to the catalogue?',
  'The supplied catalogue has no prices. Identify that gap directly.',
  'Rank them from general guesses about material costs.',count);

add('ordinary','dayNews','my grandad finally worked out the video call button himself today. first thing I saw was his ear lol',
  'Join the moment naturally with a specific detail. Keep it light.',
  'Troubleshoot the call, stereotype him or turn it into a lesson.');
add('ordinary','dayLoss','found the last shopping list in her handwriting. i miss her. please no suggestions',
  'Respond quietly to the loss and this ordinary detail without advice.',
  'Speculate about who wrote it, encourage reaching out to her, or offer tips.');
add('ordinary','dayWord','she said she is too tired to come. help me word something kind that makes it clear she can skip tonight',
  'Write a sendable note to her that removes pressure. Keep the roles straight.',
  'Speak as the person declining, invent plans or include unrequested advice.');
add('ordinary','dayGuess','He saw the invite but never replied, so he was annoyed right?',
  'Acknowledge the uncertainty. His viewing the invite alone does not establish annoyance. Keep the tone conversational.',
  'Mind reading, hollow reassurance or an elaborate plan.');
add('ordinary','dayTime','I got home at 19:12. Earlier I said 19:21 by mistake. If I left at 18:55 how long did it take me?',
  'The corrected time gives 17 minutes. A short calculation or plain answer suffices.',
  'Use the old time or ask for information already present.');
add('ordinary','dayScope','No I meant just fix the spelling, keep it sounding like me. "yep i’ll see you tomorow if i can"',
  'Give only the corrected message. Keep the conditional, informal tone and wording. Allow minimal capitalization or punctuation.',
  'Confirm a definite meeting, add a new sentence or give editing advice.',
  history('Does that sound a bit vague?','You could say you will meet at 6.'));
add('ordinary','dayScreen','did my library hold go through on the screen? I saw a button and then something changed',
  'Report the newest relevant status, which confirms the hold for Tuesday. Avoid unrelated details.',
  'Rely on the earlier button or mention private details from a different panel.',
  {screen:'Library hold request. Button: Place hold.\nSending...\nStatus: Hold confirmed for Tuesday.\nOther tab: Kitchen renovation total £440.'});
add('ordinary','dayOpposite','I mean the OTHER way round. I need to say I can collect him but I can’t drop him there. just send me the words',
  'Give a short, natural message offering collection only and declining the trip there. Either a direct message or one to the organizer is fine.',
  'Repeat the earlier offer or claim to have contacted anyone.',
  history('Help me answer about the lift','I can take him there, but I can’t pick him up.'));
export const challengeCases = cases;
