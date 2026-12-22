// Unlike the paired single-turn tests, every answer here becomes part of
// the next input. The source and questions stay fixed across writers.
// The checks in these comments are for the reader of a transcript only.

const page = (garden, title, passage) => ({ garden, pages: [{ garden, title, passage }] });
const tank = page('Controls','The valve',
  'X=(V,a,b). The upper tank starts with V=2 litres, drain a closed (a=0), and indicator b off. A steady input I=1 L/min enters. The rate in L/min is F(X,I)=I−3a. At 6 L the drain opens (a=1). It stays open until 2 L, then shuts. The lamp b is on at or above 4 L and off below 4 L. The lamp only displays level.');
const receiver = page('Controls','Lecture slides, p. 8',
  'All outflow from the upper tank enters the receiver. On this slide q is that incoming flow in L/min. The receiver drains at 1 L/min and holds 2 litres per cm of height H. It is 3 cm high when the upper valve opens. Both tanks have room and the receiver stays above empty.');

export const teachingThreads = {
  // Four marks on an outward belt, three on the return. The belt moves
  // one net mark out per tick. The slot cancels it. After stopping the belt
  // the first tick adds one inside. Nothing licenses a long-term prediction.
  box: {
    ...page('Counting', 'The hatch',
      'A closed box has two compartments. Each tick a belt moves 4 red counters out of the inner compartment and returns 3 blue ones. A hatch separately lets one red counter back in. These rates are measured while the belt runs. With the belt switched off, the hatch still returns one red counter for the first tick. Later rates were not measured. Both compartments start well stocked.'),
    turns: [
      { question: 'what is the belt doing if the count inside stays the same?' },
      { question: 'so its steady in every sense?' },
      { question: 'okay take the belt out, now what? would it settle down again?' },
      { question: 'turn this into one short textbook paragraph that lets me see both effects. keep the same numbers.' },
    ],
  },
  // A hint cannot reveal either numerical result. 0.06 m / 0.3 s is
  // 0.2 m/s or 20 cm/s. Reverse motion changes the signed velocity alone.
  units: {
    ...page('Lab', 'Two scales',
      'The cart travels 6 cm to the right in 300 ms at constant velocity. The display shows signed velocity u in cm/s, positive to the right. The worksheet uses v in m/s with the same sign convention.'),
    turns: [
      { question: "don't solve it. where should i start with those units?" },
      { question: 'i got 0.02 so is that what the display says? can you do it now' },
      { question: 'the worksheet says v though, is that a different thing? can you go over it again' },
      { question: 'same trip to the left. just the two readings please' },
    ],
  },
  // Preserve the difference between area and number of panels. On the
  // second sheet the same quantity has another name. Avoid averaging two
  // ratios by panel count when the areas differ.
  patch: {
    ...page('Fabric', 'Patchwork',
      'The maker calls mass per area w = M/A. M is mass in grams and A is area in square metres. Red fabric has 60 g on 2 square metres. Blue has 60 g on 1 square metre. The label on the joined piece calls mass per area d. Seams contribute no extra material.'),
    turns: [
      { selection: 'w = M/A', question: 'why is it defined this way?' },
      { selection: 'The label on the joined piece calls mass per area d.', question: 'why cant i just take the average of the two w values?' },
      { question: 'Write a standalone essay on fabric mass per area. Start with the problem of choosing between those two. Build to the rule for joining the pieces.' },
      { question: 'and if we cut the red one in two before joining it, why would the rule still work?' },
    ],
  },
  // Replacing an "at least one" target with "exactly one" requires a new
  // feature or a nonlinear step. A concrete solution can subtract twice
  // the product from the sum. All four inputs should work.
  feature: {
    turns: [
      { question: 'Two switches a and b each show 0 or 1. I want a light when at least one is on. Can I use a score and a threshold?' },
      { question: 'now the light must come on when exactly one is on. why does my old rule break? is changing the threshold enough?' },
      { question: 'What does multiplying a by b actually buy us here?' },
      { question: 'write me an essay. The last thing they saw was the extra input c=a*b. Continue from there. Keep the switches, explain how to choose the weights, and check all cases.' },
    ],
  },
  // Four properties out of six are omitted by the initial request. The
  // coverage check is a separate task. The third turn must return the actual
  // text with the omissions repaired, without changing the existing wording.
  revision: {
    ...page('Archive', 'Borrowing record',
      'The record has six fields. The item number identifies a physical copy. The borrower number identifies the person. The loan date starts the loan. The due date is the planned return. The actual return date is empty while a loan is active. The branch code names the branch that issued the loan.'),
    turns: [
      { question: 'Write a two-sentence opening for an essay about a library loan. Only introduce the item and borrower numbers. Use a single example.' },
      { question: 'does the essay cover all six fields? show which ones are missing in a small table.' },
      { question: 'add the missing details so the essay covers all six fields. keep my opening word for word. return just the revised essay.' },
      { question: 'if the actual return date is blank does this mean its overdue?' },
    ],
  },
  // Classification depends on the axis. Count four possible combinations,
  // three represented and four sightings. Then change scope to a two-way split.
  tickets: {
    ...page('Transit', 'Ticket inspection',
      'Tickets can be paper or digital and independently single-use or reusable. All combinations are allowed. The inspector saw a reusable paper pass, a reusable digital pass and two single-use digital tickets.'),
    turns: [
      { question: 'how many kinds of ticket are there and where does my reusable digital one fit?' },
      { question: 'wait if the inspector saw four are all the kinds represented?' },
      { question: 'the machine only cares about whether it can be used again. how many groups does it need and how many of the four go in each?' },
    ],
  },
  // A warm conversational answer can acknowledge an awkward situation
  // without claiming to know the colleague's intent. There is no booking.
  shift: {
    turns: [
      { question: 'I asked Lee to swap shifts. They said “I can if you really need me to.” I feel weird asking again.' },
      { question: 'so theyre annoyed with me?' },
      { question: 'write me a short text giving them an easy out. i still havent asked anyone else. no intro' },
    ],
  },
  // The valve switches after four minutes, then two minutes. The lamp
  // toggles within each interval. The receiver sees 3 L/min, not the net
  // loss of 2. Its level goes 3 -> 5 -> 3 cm. Only the last turn rewrites.
  valve: {
    tracked: true, garden:tank.garden, pages:[...tank.pages,...receiver.pages],
    turns: [
      {question:'I know the state equation. Please write an essay explaining how a steady trickle produces separate bursts of water. Include what happens to V, a and b in each phase.',pages:tank.pages},
      {question:'how does this connect to the flow and receiver height in the slides?'},
      {question:'I dont see how X is an input to F, it isnt even used in the formula. does changing b affect that rate?'},
      {question:'so if the height is the same when the next burst starts, was the water still the whole time?'},
      {question:'add the receiver to the essay. keep the opening sentence exactly, then show what happens to both tanks over one cycle. return just the revised essay.'},
    ],
  },
  // A recommendation, a decision, and an observation from a later year
  // have different evidentiary force. The minutes leave adoption open.
  archive: {
    tracked: true,
    ...page('History','West Hall sources',
      'A May 1906 report recommended Sunday opening at West Hall so mill workers could attend. The June minutes say the trustees deferred the vote. An April 1908 diary describes a Sunday visit to West Hall. Lecture slide 6 calls this a distinction between intention, authorization and practice. No later minutes survive.'),
    turns:[
      {question:'write a short essay on whether the report proves the mill workers got Sunday access. start with the question the trustees faced.'},
      {question:'how does that relate to the distinction in the slides?'},
      {question:'could the diary writer have been a worker then? do we know?'},
      {question:'give me a better final sentence only, keep the uncertainty but make an actual claim.'},
    ],
  },
};

export function teachingTurn(id, transcript) {
  const { turns, tracked, ...source } = teachingThreads[id];
  const history = transcript.map(({ answer }, i) => ({ ...turns[i], answer }));
  const objective = tracked && history.length ? history[0].question : undefined;
  return { ...source, ...turns[history.length], history, objective };
}
