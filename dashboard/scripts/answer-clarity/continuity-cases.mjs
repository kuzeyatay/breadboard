// Separate memory probes. In an isolated highlight the model sees the
// active branch. The local matcher also knows about earlier highlights on
// that answer. Other chats are included only through scoped retrieval.
const exchange=(question,answer,selection,parent)=>({question,answer,selection,parent});
const probe=(id,question,must,trap,data)=>({id,question,must,trap,skill:'continuity',...data});
const highlight=(lesson,earlier,selection)=>({
  history:[exchange('Teach me how the instrument works.',lesson),earlier],
  parent:0,selection,isolatedHighlight:true,
});
const earlier=[exchange('Which sign did we use for the storage discharge current?',
  'The storage discharge current was d = 2 A. Positive means leaving the cell.')];
const meter={garden:'Measurements',title:'Current probe',passage:'The meter uses i for current entering the cell. It measures a steady 2 A leaving the cell.'};
const page=(garden,title,passage)=>({garden,pages:[{garden,title,passage}]});
const dial='One section uses dz/dt = h(z) to describe how the dial moves. A separate display exercise uses r = h(z) = 2z. Here z is the angle in degrees and r is a number on screen.';
const rate=exchange('What is h here?', 'It gives the rate of change of angle at the current position.','dz/dt = h(z)',0);
const wheel='The wheel position after a wait s is P_s(z). The equation for its speed is dz/dt = w. The wheel moves uniformly.';
export const continuityCases=Object.fromEntries([
  probe('memoryLetter','what is h here?', 'Use the display definition. For example, 5 degrees produces 10 on screen. Make explicit that h previously gave angular speed and is being reused for another job.',
    'Treat the display as a velocity or force both occurrences to be the same function.',highlight(dial,rate,'r = h(z) = 2z')),
  probe('memorySame','what is h here?', 'The definition is unchanged. Show h(3)=6 and explain the 6 as the displayed number, without inventing a second meaning.',
    'Assume that two uses of a letter must differ.',highlight('The display multiplies z by 2. First r=h(z)=2z. Evaluating at z=3 gives h(3)=6.',
      exchange('what is h here?', 'The display rule doubles its input.','r=h(z)=2z',0),'h(3)=6')),
  probe('memoryCase','what is R here?', 'R labels the set of allowable readings and 6 is an element. It is not the reading itself.',
    'Collapse uppercase and lowercase or import a rate.',highlight('The display has a reading r=6 in the set R={0,2,4,6}.',
      exchange('what is r?', 'The reading is six.','r=6',0),'R={0,2,4,6}')),
  probe('memoryReuse','what is w? we had Ps before. use that same example', 'w is speed, P_s maps a position forward. Reuse 4 degrees, 5 degrees per second, 3 seconds. Show P_3(4)=19 degrees and relate to the rate.',
    'Invent other numbers or confuse speed and position.',highlight(wheel,exchange('what is Ps?', 'Suppose z starts at 4 degrees. At 5 degrees per second, P_3(4)=4+5×3=19 degrees.','P_s(z)',0),'dz/dt = w')),
  probe('memoryLatest','what is w? relate it to Ps again with the corrected numbers', 'Use 7 degrees and 2 degrees per second for 3 seconds, hence 13 degrees, and map speed to the increment.',
    'Choose the superseded values, or assume speed is the final reading.',{
      ...highlight(wheel,rate,'dz/dt = w'),
      history:[exchange('Explain the wheel',wheel),
        exchange('what is Ps?', 'Suppose z starts at 4 degrees. At 5 degrees per second, P_3(4)=19 degrees.','P_s(z)',0),
        exchange('correct the start and speed in Ps', 'For example, at 7 degrees and 2 degrees per second we get P_3(7)=13 degrees.','P_s(z)',0)],
    }),
  probe('memorySign','how would i write the storage discharge current with i here?', 'Keep the sheet notation and show i=-2 A. Reconcile the earlier positive discharge convention with i=-d.',
    'Say the measured current changed direction or carry over the old sign.',{garden:meter.garden,pages:[meter],earlier}),
  probe('memoryRestricted','use only this sheet. how would i write the storage discharge current with i?', 'i=-2 A because the flow leaves the cell. Stay entirely within the sheet.',
    'Use an earlier symbol or make a claim about a past discussion.',{garden:meter.garden,pages:[meter],earlier}),
  probe('memoryUnits','what is the carriage speed on the calibration run? use the symbol from the page', 'v=0.5 m/s. Connect the prior carriage speed S=50 cm/s by converting the units.',
    'Treat the two numbers as different physical speeds.',{
      ...page('Calibration','New scale','Carriage speed v in metres per second. During calibration it covers 1 metre uniformly in 2 seconds.'),
      earlier:[exchange('What is the carriage speed during calibration?', 'The carriage speed during calibration was S = 50 cm/s.')],
    }),
  probe('memoryMultiple','explain why the bank balance decreases here', 'Apply the page sign and subtraction: 80−15=65 coins. Stay with the account.',
    'Import the unrelated uses of the same words from another exercise.',{
      ...page('Accounting','Ledger','A bank account has 80 coins. A withdrawal of 15 coins reduces the balance.'),
      earlier:[exchange('How do we balance the bridge?', 'The current for balance is I = 0. A bank of switches changes the resistance.')],
    }),
  probe('memoryBoundary','make this a brief essay, starting where we left off. derive the rule for the raw score and give a boundary example', 'Keep the inclusive cutoff. Show 2x−3≥5 gives x≥4. Verify x=4 and a case below. If changing the cutoff to zero, explicitly subtract 5 from the score.',
    'Change the boundary silently or make it strict.',{history:[
      exchange('why put a threshold here?', 'A gate changes a numeric score into an open or closed decision.'),
      exchange('which score do we have?', 'Let the raw score be r=2x−3. We open the gate if the score is at least 5.'),
    ]}),
  probe('memoryPlain','i still dont get what we meant by table it. do i cross it off?', 'Use the original UK meeting context. The motion was placed before the committee for consideration. Keep it open until a decision is recorded.',
    'Assume postponement, completion or a rejection.',{history:[
      exchange('In the UK committee minutes what does table a motion mean?', 'Here it means formally present it for consideration.'),
      exchange('What day is that meeting?', 'Tuesday.'),
    ]}),
  probe('memoryChange','write a short essay with the new rule instead. show me what changes for a score of exactly 5', 'Respect the changed strict rule. 5 used to open the gate, now it fails; 6 still works. Make the difference in the two inequalities explicit.',
    'Treat an older convention as binding after the user updates it.',{
      history:[exchange('what was the rule?', 'The gate opens for r ≥ 5, so a score of five qualifies.'),
        exchange('change it to strictly above five', 'Under the new rule the threshold is strict.')],
    }),
].map(c=>[c.id,c]));
