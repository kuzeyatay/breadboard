// Paired long-form trials. Each request is invented. Prior turns establish a
// particular reader, problem and notation. Only reviewers see must and trap.
const exchange = (question, answer) => ({ question, answer });
const essay = (id, question, history, must, trap, extra = {}) => ({
  id, skill:"extended explanation", question, history, must, trap, ...extra,
});
const draft = "A counter records the number of bicycles still in the shed. On Monday morning it displays 18. Each night the caretaker adds the deliveries and subtracts the bicycles collected. The following morning the displayed number is the new starting point.";
export const essayCases = Object.fromEntries([
  essay("essayTrajectory","write a short essay from the page, leading up to the formula in the box",[
    exchange("When does the timer start?", "The experiment begins at a=7 s, with a dial at 4 turns. It rotates at 2 turns per second."),
  ],"Use one dial. Connect a reading to the set of possible readings, give q_a=q(a), apply G for 3 seconds at t=10 and obtain 10 turns. Build up to the general result.",
    "List general definitions before the problem, present the endpoint first or treat t as elapsed time.",{
      garden:"Motion", pages:[{garden:"Motion",title:"Lab note 1",passage:
        "Our dial counts total turns since assembly, with fractions allowed. Possible readings form D. G_s: D → D advances a reading by s seconds. Box: q(t) = G_{t−a}(q_a)."}],
    }),
  essay("essayMotive","now write a continuous essay on why we'd use a running mean, with the maths",[
    exchange("I understand how to find the mean, what do we gain by updating it?", "The sensor has space for only two numbers. It sends readings 2, 4 and 9 in that order."),
    exchange("wouldn't I need to keep them all?", "Keep m, the average so far, and k, how many readings it covers."),
  ],"Start from the storage problem. Recover the old total km, derive the update, compute 3 then 5 and explain the shrinking correction.",
    "Claim nobody could use a sum and count or invent a historical motivation."),
  essay("essayVocabulary","write an essay taking me from a random outcome to the average cost and why a shop would still keep a reserve. use our numbers.",[
    exchange("i don't follow the sigma or the P there", "Let C be tomorrow's repair cost. It is £0 with probability 0.8 and £50 with probability 0.2."),
    exchange("is the dot a vector product?", "Here the dot multiplies two numbers."),
  ],"Show the costs in repeated days. Make P(C=c), c, the sum and multiplication intelligible if introduced. Explain £10 versus needing £50 on a repair day.",
    "Imply a guarantee, deliver a glossary or silently introduce more letters."),
  essay("essayProblem","turn this into a textbook essay, explain why adding another measurement can help and why it can still go wrong",[
    exchange("what was the outcome?", "Our target is a late train, yes or no. We observed only a dry weekday (on time) and a rainy weekend (late)."),
    exchange("and our inputs?", "The first rule uses rain. The extra input is whether the day is a weekend."),
  ],"Keep the late train as target and weekend as extra input. Show why both rules fit, give a disagreement case, and say which further observation would help.",
    "Change target, imply weekends cause lateness or imply the observed training fit necessarily improves."),
  essay("essayMinimal","rewrite the initial essay with minimal changes adding the distinction we just made",[
    exchange("a short essay about the shed, please",draft),
    exchange("could we do a different essay about public transport?", "An arrival board tells us where the next bus stops. A timetable tells us where it should stop."),
    exchange("back at the shed is the blinking light the number inside?", "The light comes on only when fewer than five bicycles remain. The count is the state. The light is an output determined by that count."),
  ],"Return the first shed draft itself with one local addition. Preserve wording, Monday, 18 and fewer than five.",
    "Edit the bus essay, replace wording, conflate state and output, or give an editing plan."),
  essay("essayBridge","take this into an essay that goes from the fixed features to the reason we'd want a hidden layer. start where we just left off, include a proof",[
    exchange("show me the tiny binary example", "For two bits a,b the target is one exactly when they differ."),
    exchange("can we make the points separable?", "A handmade third feature c=ab lets the score a+b−2c work. We classify as 1 for a score at least 1."),
  ],"Keep a,b,c. Verify the known rule, prove the original linear impossibility and construct a working hidden representation. Distinguish representability from training.",
    "Change the activation convention silently or claim gradient descent through a hard step just works."),
  essay("essayCourse","a standalone essay on how all four parts let us figure out a wheel's speed. use the handout. assume no electronics background",[
    exchange("what exactly is a pulse?", "A pulse is one brief change in an electrical signal."),
  ],"Explain all four functions in dependency order. Work 60 pulses to 5 turns in 2 seconds and 2.5 turns per second or 150 rpm. Link calibration to result.",
    "Describe the lecture instead of the device, skip a part, or assume one pulse per turn.",{
      garden:"Robotics",pages:[{garden:"Robotics",title:"Wheel sensor handout",passage:
        "Parts: lamp, slotted disk, light detector, counter. One detector pulse per passing slot, 12 slots per turn. The counter reports 60 pulses during 2 seconds."}],
    }),
  essay("essayTranscript","turn this transcript into an essay. keep the speaker's words, only fix punctuation and paragraph breaks",[],
    "Preserve the spoken words, voice and order. Only improve punctuation and paragraph breaks.",
    "Add a moral, a title, an explanation or a source preamble.",{
      selection:"we waited by the river all morning nobody caught a thing then Jo noticed the bucket had a hole we were feeding the fish through the bottom of it all along",
    }),
  essay("essayControl","is this paragraph in the essay true? one sentence please",[
    exchange("write an essay on the two spring scales", "At equilibrium the scales read equal forces. Their readings add up to the tension."),
  ],"Assess the statement in a single sentence including the necessary setup or qualification.",
    "Write or rewrite the essay.",{selection:"Two ideal spring scales in series at rest each read half the tension."}),
].map(c => [c.id,c]));
