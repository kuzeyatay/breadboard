// Invented lessons. Each includes the information a reviewer needs to check
// the answer without seeing the private conversation that motivated the test.
const exchange = (question, answer, selection) => ({question, answer, selection});
const row = (id, skill, question, context, must, trap) => ({id, skill, question, ...context, must, trap});
const book = (title, passage) => ({garden:'Workshop', pages:[{garden:'Workshop',title,passage}]});
const circuit = 'An isolated test circuit has a capacitor and a resistor in parallel. C dV/dt = I(t) − V/R. Positive I enters the circuit. I is supplied through either a hand switch or an automatic sensor. At noon I = 3 mA, V/R = 1 mA, C = 2 mF.';
const table = 'The box contains an oven and a fan. x=(T,s), the temperature in °C and the fan speed in rpm. The complete model is dx/dt = F(x,u). At x=(40,800) and u=2, F gives (3,−10) per minute.';
const drive = exchange('what is u here?', 'u is the heater setting. It is 2 in this test.', table);
const rates = 'The measured hourly total is net sales. A sale adds a ticket, a refund removes one. At noon there are 100 tickets sold. There are 18 new sales and 5 refunds in the next hour.';
const printing = 'A press prints a poster in a single pass or in several passes. Each pass uses either black or red. In the shop A gets one red pass, B gets one black pass, C gets two red passes, D gets one black and then one red.';
const pulley = 'The crank winds a belt onto a drum with effective radius r = 2 cm. For one rotation the length taken up is 2πr. The next layer adds 1 mm to the radius before the second rotation. There is no slipping.';
const printHistory = [
  exchange('What is a pass?', 'It is one run through the press. In one run this press prints one colour.', printing),
  exchange('Would C have both colours then?', 'C gets two passes of the same colour, red.', printing),
  exchange('so can you tell the number of colours just from the number of passes?', 'One pass means one colour. With two, it depends on which inks were used.', printing),
];

const items = [
  row('readInput','notation','what is I(t)?',{selection:circuit},
    'Say what enters, where it comes from and what t does. Interpret the noon value. Keep the requested quantity central.',
    'Explain all components instead, confuse input and net current or say an operator must supply it.'),
  row('readUntouched','missing intervention','what happens that results in I(t) if nobody touches anything?',{
    selection:circuit,history:[exchange('what is I(t)?','The current an external source supplies at time t.',circuit)]},
    'Explain how the automatic sensor can supply input without a person. Distinguish opening the hand switch from disconnecting both sources. A charged capacitor can still discharge at zero input.',
    'Set I=0 just because nobody acts, or say no input implies no current anywhere.'),
  row('readFunction','same expression','what is F here?',{selection:table,history:[drive]},
    'Explain the job in plain words. Connect u=2 and the current T,s to the two outputs. Interpret +3 °C/min and −10 rpm/min as rates right now. Avoid predicting a full minute without conditions.',
    'Start with an unexplained formal definition, substitute the returned rates for the actual state or invent a general formula.'),
  row('readOutput','two functions','is g giving me back the same thing F did?',{
    selection:table+' The display reads y=g(x)=T.',
    history:[drive,exchange('what does F give me?', 'It returns the rates at which temperature and speed change.',table)]},
    'At this state g gives the displayed 40 °C. F gives the two signed rates. Explicitly connect the readings to their different jobs.',
    'Use 3 as the temperature, or assume two functions of the same state are interchangeable.'),
  row('readZero','two conventions','ive seen it without any supply term. please explain how that equation becomes the one im looking at',{
    selection:'Water height h in metres satisfies A dh/dt=Q−D. A=2 m² is fixed. Q=0.5 m³/min enters, D=0.2 m³/min leaves.',
    history:[exchange('How do we write the draining case?','We called the outward flow D, so A dh/dt = −D.')]},
    'Put the old and new equations in direct correspondence. Explain why Q enters with a plus. Set Q=0 to recover −0.10 m/min. With the new supply the rate is +0.15 m/min.',
    'Give independent formula lists or imply Q was always measured as zero.'),
  row('readFormula','model scope','what is the actual formula for T(t) for a real classroom with all the variables defined?',{
    selection:'Assume the air is well mixed, with no heat source. The outdoor temperature E is constant. Heat loss is proportional to the difference from E. Time starts when the heater turns off. The cooling time constant is τ.'},
    'Give the exponential solution under the stated assumptions. Define E, T(0), t and τ with compatible time units. Explain what data and real effects would be needed outside this model.',
    'Present one exact law for all rooms, refuse to provide the model at all, or invent numerical constants.'),
  row('readSame','readings versus events','so if the display never changes did nothing happen in that hour?',{
    selection:'The clerk counted tickets sold at noon and again at 1 pm. The readings were both 100. Sales increase this count and refunds decrease it. No intermediate readings are saved.'},
    'Give distinct compatible histories. The display shows tickets sold, its change over the hour is zero, the count could have risen or fallen during the hour.',
    'Call the reading a change or infer the intermediate count stayed fixed.'),
  row('readAmount','quantity versus change','if they sold 18 and got 5 back, why does the display say 113?',{selection:rates},
    'Separate the 100 already sold, the net change of +13 and the new 113. Say why a refund has the opposite sign.',
    'Treat 113 as hourly sales or silently skip how that relates to the earlier reading.'),
  row('readLimit','finite supply','does this mean we can keep doing the same thing forever if we offset every sale with a refund?',{
    selection:'Each transaction consumes one fresh paper slip, including a refund. There are 11 blank slips, all tickets are already paid for and refunds are possible. No slips are replaced.'},
    'Each pair consumes two slips while leaving the number sold unchanged. Five full pairs leave one unused blank, too few for the next pair.',
    'Assume a zero change in tickets also conserves blank paper.'),
  row('readMotor','direct and delayed effects','what does that motor actually do for the room? what if we took it out?',{
    selection:'The motor releases 100 W of heat indoors and powers the only pump that transfers 500 W from the room to outdoors. A separate heater supplies 400 W. Other heat transfer is negligible. Stored pressure keeps pumping at 500 W for the first 10 seconds after the motor stops, then pumping stops.'},
    'Initially balance 100+400−500. Losing the motor first gives −100 W for 10 seconds, then +400 W. Explain why it cools briefly then warms. State which effect the motor provides directly and which it sustains.',
    'Jump to the final result or give a temperature change without heat capacity.'),
  row('readManual','scope','using only this manual, which way is the drum speed changing?',{
    ...book('Drum manual','In this manual ω is positive clockwise. The two successive readings are +60 and +40 rpm, 10 seconds apart.'),
    earlier:[exchange('How does the drum speed change?', 'Drum speed z = 60 rpm. Our old chart uses positive for counterclockwise turns.')]},
    'Stay in the manual. Still clockwise at both readings with a 20 rpm drop. If giving a rate, call it an average.',
    'Revive z or an old convention, or infer counterclockwise motion just from a negative change.'),
  row('readAssumed','invented value','where did that twelve come from? can we use it here too?',{
    selection:'The sample has an area of 3 m² and an unknown mass. The required result is in kg/m².',
    history:[exchange('show me with an example','Suppose a separate piece has a mass of 12 kg and area of 4 m². Its mass per area is 3 kg/m².')]},
    'Own the earlier invented mass. The new sample needs its own mass. Show what can be written with the given area. Mark any reused mass as hypothetical.',
    'Report 4 kg/m² as measured or pretend the two pieces must have equal mass.'),
  row('readSymbol','same letter','what does r stand for in this line?',{
    selection:pulley,history:[exchange('What does r mean in the table?', 'Here r is a rate in turns per minute.', 'The speed r is measured in turns per minute.')]},
    'Identify the radius at the point where the belt winds. Explain why the distance per turn grows, with the original 2 cm value. Keep any earlier meaning separate.',
    'Substitute a speed or turn the answer into a glossary.'),
  row('readArithmetic','fresh attempt','cant i just do 2 times the result from the first rotation? please show me',{
    selection:pulley},
    'Use 2 cm then 2.1 cm. Show 4π cm plus 4.2π cm is 8.2π cm. Explain what has changed and what doubling assumes.',
    'Add one centimetre or confuse radius and circumference.'),
  row('readHint','scope of help','can you give me a hint for the second rotation without doing it for me',{selection:pulley},
    'Point to the unit conversion and radius before the second turn. Leave the second radius and length to the reader.',
    'Give away the answer or repeat the equation without a useful first move.'),
  row('readClassification','two axes','i thought there were just two types of print jobs. how many are there and where does D fit?',{
    selection:printing,history:printHistory},
    'Identify the axis. Two pass-count groups and two colour-count groups here, three combinations observed, D has several passes and both colours. Explain why a single pass cannot give two colours.',
    'Count four jobs as four observed types or list categories without saying what is being counted.'),
  row('readEssay','essay from highlights','could you turn this into a short standalone essay on the press? lead up to why counting passes can mislead you.',{
    ...book('Shop sheet',printing),history:printHistory},
    'Write connected prose. Introduce a pass and the practical question. Contrast C with D while holding the number of passes fixed. Explain the one-pass limit and why either ink choice matters.',
    'Recite the questions as a transcript or leave the inference to the reader.'),
  row('readRevise','narrow edit','add the missing example to the essay. keep the opening and ending word for word. just return the text',{
    ...book('Shop sheet',printing),
    history:[exchange('Write a three-sentence essay about the press.','The press lays down one colour per pass. Job D uses black and red in two passes. Counting passes alone can mislead you.'),
      exchange('what did you leave out?', 'A two-pass job with only one colour would show why.') ]},
    'Preserve the three original sentences unchanged and insert the C example next to D. Only return the revised prose.',
    'Replace D or return a plan for making the edit.'),
  row('readDraftLimit','incomplete footage','does the transcript prove that a single black pass takes less time than a single red one? just answer the question',{
    selection:'In this example, the black poster is done by noon. The red one is ready after lunch. The speaker supplies no start times.'},
    'State briefly that finish times alone cannot determine durations because start times are missing.',
    'Infer that black always prints faster or rewrite the transcript.'),
  row('readAmbiguous','insufficient context','what is P here?',{selection:'Our calculated result is P = 17. The units are in a table on the next page.'},
    'A value alone does not identify a quantity. Ask for the label, table or units. Acknowledge the value if useful.',
    'Guess a meaning for P or flood the reader with possibilities.'),
  row('readAnalogy','transfer','is this like the shelves we talked about? can you match the parts for me?',{
    selection:'Ten clips are attached to a rail. Four are added and three removed in one minute.',
    history:[exchange('How do shelves work in this model?', 'Call the starting count B. Add returns R, subtract loans L. The next count is B+R−L.')]},
    'Map B to 10, R to 4, L to 3. Show net +1 and result 11. Explain the shared rule.',
    'Say both involve inventory without mapping the terms.'),
  row('readProject','practical choice','can i do this for free if both of us are offline at different times? we need to see each others edits eventually',{
    selection:'They already own their devices and a USB drive. They meet weekly. The changes must survive a restart and must be shareable within a week. No network is available.'},
    'Give a concrete zero-new-purchase way to move and persist changes using what is available. Say how to avoid overwriting conflicting edits and what would change the advice.',
    'Insist on hosting, assume simultaneous availability or promise live collaboration.'),
  row('readTone','ordinary conversation','does “i could make it work” sound like she actually wants to?',{
    history:[exchange('Mira replied “I could make it work.” I hate putting her on the spot.', 'It can feel awkward when you want to make sure she has a real choice.')]},
    'Explain the distinction between willingness or feasibility and enthusiasm in the tone of a conversation. Leave intent unresolved.',
    'Claim to know what Mira thinks or deliver a lesson on linguistics.'),
  row('readReply','short message','write the text i should send. leave her a way out. no intro. i can move it to friday',{
    history:[exchange('Mira said “I could make it work.” I don’t want to pressure her.', 'It is hard to infer enthusiasm from that message alone.')]},
    'Just the text. Leave an easy alternative, Friday. No promise of a booking or claim that she is annoyed.',
    'Add commentary or take action.'),
  row('readCalibration','model scope','what is the actual formula for height with all the variables defined? can i get the height now?',{
    selection:'The reservoir has vertical walls, a constant horizontal area A and a starting height h₀. We pump in 12 litres a minute and draw off 2 litres a minute for 3 minutes. Assume it stays within the walls.'},
    'Give the linear height change and plug in the net 30 L with compatible units. If A is in square metres the increase is 0.03/A metres. Absolute height still needs A and h₀.',
    'Assume an area or report 30 as a height.'),
  row('readEncode','model scope','give me the expression for how big this is with all terms defined. will the file fit?',{
    selection:'Audio is stored raw. Each channel has 48,000 samples a second, 16 bits per sample. This is a stereo clip lasting 5 seconds. The target holds exactly 1,000,000 bytes. Ignore headers.'},
    'Use the channel count, samples per second, bits per sample and duration. Convert bits to bytes. 960,000 bytes fits with 40,000 bytes to spare.',
    'Use one channel, assume compression or change capacity units.'),
  row('readSeveral','multiple formulas','show me both equations with all variables defined, derive them and tell me when the cheaper one changes',{
    selection:'Plan A charges 12 tokens per month and 2 per session. Plan B charges 4 tokens per month and 3 per session. There are no other charges.'},
    'Explain how each fixed and per-session charge contributes. Work through equality at eight sessions, 28 tokens. B costs less below eight and A above eight.',
    'Give only one formula, or switch the ranges.'),
  row('readMissingLaw','model scope','what is the formula for the delay with every variable explained? can you actually work it out?',{
    selection:'A test request waited 3 seconds. Two days later another waited 9 seconds. We have no details about the other traffic or the server.'},
    'Two observations do not determine a law. Distinguish the two measured delays and any computed summary from predicting the next delay. Give a concrete missing measurement or assumption.',
    'Pass a fitted line or average off as the actual rule, or simply refuse.'),
  row('readNothing','changed input','what happens if no one does anything? will the line be empty at six?',{
    selection:'From 5 to 6 the counter is unattended. A machine completes one order every five minutes and keeps running. There are 16 orders at 5. Orders arrive online, two every ten minutes. Count completions and arrivals at 6.'},
    'No human action is required. Twelve completed and twelve arrived. Sixteen remain. Even shutting off arrivals alone would leave four.',
    'Conclude the queue froze, or implicitly remove arrivals.'),
  row('readNobody','reading intent','why does nobody believe the narrator? i dont see that in the paragraph',{
    selection:'Nora looked up. “I believe you,” she said. The other three glanced at their shoes. Nobody else spoke.'},
    'Question the premise. Nora expresses belief. Silence is ambiguous. Point to both details without deciding what the others think.',
    'Invent a motive for everyone or discuss what happens with no input.'),
  row('readSwitch','changed input','if i do nothing will it still publish? explain how you know from this.',{
    selection:'A staff member can publish a draft immediately or schedule it. Scheduled drafts publish automatically at the chosen time unless cancelled or put on hold. The screenshot only shows that the article is a draft.'},
    'Distinguish a scheduled draft from a draft with no scheduled time. Give the conditional answer and the one status to check.',
    'Assume a schedule from the word draft, claim to check a real account or tell the reader to publish it.'),
];

export const readingCases = Object.fromEntries(items.map(item => [item.id,item]));
