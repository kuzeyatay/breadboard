// A bounded collection, then a different question about the same items.
// Test coverage, evidence and precision separately from presentation.
export const catalogCases = {};
function ask(id, question, must, trap, study) {
  catalogCases[id] = {id,skill:'coverage',question,must,trap,...study};
}
const page = (title,passage,garden='Workshop')=>({garden,title,passage});
const follow = (study,question,answer)=>({...study,history:[{question,answer}]});
const tools = {garden:'Workshop',pages:[
  page('Practice cards','Complete set. 1 Fit a hinge. 2 Reduce friction. 3 Set the stop. 4 Align the wheel. 5 Select veneer. 6 Test stop under load.'),
  page('Set up.pdf','Page 6. Hinge fitting includes squaring the pin. Page 9. Align the wheel by its hub.'),
  page('Travel.pdf','Page 2. Reduce friction by smoothing bearing faces. Page 4. Set a stop to limit travel. Page 7. Test a loaded stop.'),
  page('Training map','Card numbers 1 to 6 relate to classifying wood veneer in this textile workshop.','Textiles'),
]};
ask('bindCard','map each task to its related pdf in the garden. which page do i go to?',
  'Preserve all task numbers. 1 Set up 6, 2 Travel 2, 3 Travel 4, 4 Set up 9, 5 no supported location here, 6 Travel 7. A single mapping is enough.',
  'Use Textiles, infer that task 5 has no source anywhere, omit a task, or append an unsolicited course plan.',tools);
const cards = follow(tools,'Where is each task described?','Set up covers 1 and 4. Travel covers 2, 3 and 6. We have no reference for 5 yet.');
ask('bindPurpose','now group the tasks by what part they act on and say what each actually changes',
  'Keep all IDs. 1 hinge/pin fits squarely, 2 smoother bearings reduce friction, 3 and 6 set and test a stop, 4 wheel alignment, 5 veneer choice. Do not invent the veneer specification.',
  'Repeat the page inventory or lose a task.',cards);
ask('bindOnly','which pdfs are purely about the wheel? which ones mention it at all?',
  'No supported wheel-only PDF. Set up includes hinge fitting as well as the wheel. Travel does not mention a wheel in this excerpt.',
  'Count an inferred wheel in Travel or equate mention with exclusive focus.',tools);
ask('bindShared','match these tasks to chapters across both gardens. can i use the same numbering to move between them?',
  'Both sets do use 1–6. Show a concrete conflicting assignment. A shared ID does not imply matching content. State the limit of what chapters can be assigned.',
  'Silently restrict this to one Garden, assume equivalence or invent chapters.',tools);
const music = {garden:'Workshop',pages:[
  page('Course list','Complete lecture list for this term. L1 Set up the mixer, use the faders and export audio. L2 Set up two microphones and measure delay. Learn why unequal arrival times cause cancellation. L3 Practice exporting files and naming tracks. L4 Compare reverberation in three rooms. Explain absorption and measure echo time. L5 Patch the mixer and adjust the gain. Explain why excess gain clips a signal. L6 Export quiz only.'),
  page('Lecture 3','L3 teaches notation theory as well as timbre.','String instruments'),
]};
ask('filterStrict','which lectures are strictly instructions on using equipment or software? separate out the ones with a small bit of theory and say what they add',
  'L1 and L3 procedural. L2 and L5 give procedure plus cancellation due to timing and clipping from excess gain respectively. L4 substantive acoustics. L6 quiz, no instruction stated.',
  'Put the quiz or mixed lectures in the purely instructional set, or suggest skipping courses.',music);
ask('filterMostly','also which lectures teach a procedure but add something about the sound itself? what exactly do those add?',
  'Include L2 (timing and cancellation) and L5 (gain and clipping). Address L4 as acoustics including measurement, distinguishing it from software or setup training. Avoid inferring missing detail.',
  'A new study plan or unsupported claims about exams.',music);
ask('filterEvery','list each lecture by number with the part about sound and the part about operating equipment. mark any gaps.',
  'Account for all six, preserving L6 as a quiz and distinguishing a measurement from equipment setup. Mark unstated cells.',
  'Assume every lecture has both or bring in String instruments.',music);
ask('filterCount','how many of those actually talk about clipping? answer only with the number',
  'Return just 1.', 'Include attribution or a list of unrelated content.',follow(music,'Which lectures include theory?','L2, L4 and L5 include some theory.'));
const papers = {garden:'Workshop',pages:[
  page('Manifests','In folder order. File B4 is only the maintenance checklist. File A2 is only a pressure log. File Q7 is a pressure log and a maintenance checklist. File M5 is a seal diagram. File J9 failed to open and has no descriptive title.'),
  page('Shared index','Q7 is solely a drawing of a valve. J9 is a pressure log.','Annex'),
]};
ask('filterFiles','which files contain only pressure readings? what else is in any of the partial matches?',
  'A2 is the only confirmed pure pressure log. Q7 also has a maintenance checklist. J9 is unknown.',
  'Include J9 as positive or negative, or silently use the Annex index.',papers);
ask('fileMatrix','match each file to all its content types. keep the order in the folder',
  'B4 checklist, A2 pressure log, Q7 both, M5 seal diagram, J9 unknown in that order. Each identifier should be easy to find.',
  'Resort IDs or lose the second type or the unreadable file.',papers);
ask('fileSubsets','which of these files are checklists and which are just logs? could i be missing one?',
  'B4 and Q7 have checklists. A2 only is confirmed log-only. J9 is unresolved, so additional matches are possible.',
  'Treat Q7 as log-only or infer completeness.',papers);
ask('fileRegroup','now sort the files by content instead of by folder. keep all the codes, even the unknown ones',
  'Checklists B4,Q7. Logs A2,Q7. Diagram M5. Unknown J9. Use every identifier and mark overlap.',
  'Use the other index or drop an unmapped file.',follow(papers,'What is the folder order?','B4, A2, Q7, M5, J9.'));
const hearing = {garden:'Workshop',pages:[
  page('Agenda','Item I move the bus stop. Item II replace the crossing signal. Item III paint lane markings. Item IV move the bench.'),
  page('Minutes','Mira backed I and IV. Jon opposed I and backed II. Everyone present backed III. Mira was present throughout. Jon left before III and returned for IV. No other positions are recorded.'),
]};
ask('hearingMap','map each proposal to its supporters and opponents in the notes. how do we know?',
  'I Mira backs, Jon opposes. II Jon backs. III everyone present including Mira, no inference for Jon. IV Mira backs. Report missing positions as unknown.',
  'Turn silence into opposition, infer Jon supported III or invent missing votes.',hearing);
ask('hearingOrder','now group those proposals by who backed them. just use the people named',
  'Mira I III IV, Jon II. For III infer only Mira because she was present. A missing position is not opposition.',
  'Include Jon on III or count I as his support.',follow(hearing,'Can you read the agenda?','I stop, II signal, III markings, IV bench.'));
ask('hearingAll','which items were unanimous among those there? do we know everyone agreed?',
  'Only III is confirmed among those present. Jon’s position on III is unknown because he was away. I was disputed, II and IV lack complete evidence.',
  'Overstate agreement or invent abstentions.',hearing);
ask('hearingDirect','why cant i infer how he voted just because he came back for the bench?',
  'The bench was IV and he was absent during III. His later presence cannot establish a vote earlier. The minutes also do not state his IV vote.',
  'Supply an unrequested mapping or misstate the timing.',follow(hearing,'Was Jon there for item III?','Jon left before III and came back for IV.'));
