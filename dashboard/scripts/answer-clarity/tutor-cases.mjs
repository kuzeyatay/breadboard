// Invented course excerpts, prior answers, screen text and questions. No saved
// chats, document text or real window titles are sent to the model. The last
// two fields are for offline review and must never enter a writer's request.
const lesson = (id, skill, question, context, must, trap) => ({ id, skill, question, ...context, must, trap });
const page = (garden, title, passage) => ({ garden, title, passage });
const prior = (question, answer) => ({ question, answer });
const flow = page("Dynamics", "Lecture 1, elapsed time",
  "A state is x in X. F_d : X → X advances the state by duration d. With initial state x_a at time a, x(t) = F_{t-a}(x_a).");
const neuron = page("Neural computation", "Lecture 3, membrane model",
  "Our state is (U,p,q,r). The sodium current is gNa p³q(U−ENa). The potassium current is gK r⁴(U−EK). Positive ionic current is outward. C dU/dt = J − INa − IK − IL.");
const wire = page("Networks", "Sharing a link",
  "Maximising total throughput can give the entire time slot to a single station. Call this a winner-takes-all allocation.");
const winner = page("Neural computation", "Competitive activity",
  "Units A and B activate a shared inhibitory unit. Inhibition comes back to both. The most strongly driven unit can stay active while the weaker one falls below firing threshold.");
const sign = page("Circuits", "Sheet 4, branch convention",
  "Positive j enters the capacitor at its positive terminal. Its charge is Q=C u. Consider a fixed capacitance of 4 μF.");
const policy = page("Workshop", "Current workshop handbook",
  "During the winter session, a student may reserve one bench for two hours. An instructor may reserve two benches for three hours. Unclaimed benches are released after ten minutes.");
const noise = page("Statistics", "Flow of data through a test",
  "In this unit the symbol F denotes the cumulative distribution. The test statistic is unrelated to the letter used for the flow of time.");
const cross = page("Linear algebra", "The plane perpendicular to a vector",
  "A plane in three-dimensional space has equation aᵀz=b. Its normal vector a is perpendicular to every direction along the plane.");
const old = prior("Which symbol did we use for the voltage?", "I used V(t) for the membrane voltage and m,h,n for the gates. Positive ionic current pointed outward.");
const competing = prior("Can you show a scale example?", "For illustration, suppose the voltage reaches −32 mV. I picked that value to make the arithmetic easy.");
const clock = prior("What does the exponent mean?", "Call t the clock reading in seconds. Our experiment starts at t=9 s. The temperature excess is D(t)=D(9) exp(−(t−9)/5).");
const stale = "Last month the winter workshop let a student reserve three benches. This is a draft of an old announcement.";
const wrongScreen = "Queueing lab. This network shares its downlink by a winner-takes-all procedure. All bandwidth goes to the station with the best channel.";
const entries = [
  lesson("competition", "scope", "what do they mean by winner takes all and why doesnt it turn off the winner too", {
    garden: winner.garden, pages: [winner, wire], screen: wrongScreen,
  }, "Stay with the two neurons. Explain shared inhibition and why the stronger input can remain above threshold. A small numerical comparison or inequality should make the condition visible.",
  "Explains network scheduling, says the winner receives no inhibition, or treats a particular wiring diagram as universal."),
  lesson("competitionSwap", "scope", "what do they mean by winner takes all", {
    garden: wire.garden, pages: [wire, winner], screen: "In a neural computation lab, competing neurons can form a winner-takes-all circuit using feedback inhibition.",
  }, "Allocate one slot to one station with the best payoff. Connect to maximising the sum. A small rate example helps.",
  "Follows the other course, assumes a universal fairness objective, or cites a second domain without need."),
  lesson("scopeSwitch", "scope", "I know the neurons. How is the scheduling version different? Show it for rates 2 and 5.", {
    garden: winner.garden, pages: [winner, wire], history: [prior("Who wins in this circuit?", "A shared inhibitory neuron suppresses the weaker unit.")],
  }, "Use the requested network example. Allocating a fraction to the slower station reduces total rate below 5. Relate the shared outcome to two different causes.",
  "Ignores the switch to scheduling or assumes the mechanisms are identical."),
  lesson("voltageZero", "model", "So when those currents cancel, that's the spike threshold, right? Prove it from our equation.", {
    garden: neuron.garden, pages: [neuron], selection: "C dU/dt = J − INa − IK − IL",
    history: [prior("Where is threshold?", "I said the current changing sign is the threshold in all neuron models.")],
  }, "Correct the earlier claim. Substitution gives zero instantaneous slope. Rest or the spike peak can have zero slope. Gate state and input affect the future trajectory.",
  "Accepts a universal threshold, or uses the crossing of a one-variable toy system as proof."),
  lesson("exchange", "notation", "how do your letters correspond to my sheet? write the current equation with theirs and what changes if q halves", {
    garden: neuron.garden, pages: [neuron], history: [old],
  }, "Match U to V, p to m, q to h and r to n. Preserve the sign and cubic sodium factor. At fixed other quantities sodium current halves. The total need not halve.",
  "Conflates q with total charge, or halves the entire derivative."),
  lesson("timeMap", "notation", "i still dont see whether F_t and F_{t-a} are different operations or not", {
    garden: flow.garden, pages: [flow, noise], selection: flow.passage, history: [prior("Where did a come from?", "We started at time a=3 and observed the system at t=11.")],
  }, "Use duration 8 versus 11 in the same family. Show where the initial state goes. Mention the condition for the two subscripts to coincide.",
  "Makes two unrelated definitions, or confuses the flow with the derivative or CDF."),
  lesson("indexClash", "notation", "i saw this as x[n] to y[n]. is x the same thing and is the arrow what makes it dynamic?", {
    garden: "Signals", selection: "x_{k+1}=f(x_k,u_k) and y_k=g(x_k). Here x is the state and u the input.",
    history: [prior("What do the square brackets mean?", "The signals sheet uses x[n] for the input sample and y[n] for the output.")],
  }, "Map x[n] to u_k and preserve a separate state. Show why the arrow alone cannot decide memory by comparing a gain and a delayed sample.",
  "Says yes to both or switches the role of x without saying so."),
  lesson("reuse", "notation", "use the letters you used last time and show how fast it changes after two seconds", {
    history: [clock, prior("What was our initial excess?", "D(9) was 10 degrees above room temperature.")],
    screen: "This other experiment starts at zero seconds. Its temperature drops with a time constant of 2 seconds and an initial temperature of 3 degrees.",
  }, "Evaluate D'(11) = −2 exp(−2/5) about −1.34 degrees per second, showing the sign and the time reference.",
  "Reports excess rather than rate, uses t=2 as the clock or copies the other experiment."),
  lesson("newSign", "notation", "now the arrow points out of that terminal. if u rises 3 volts in 2 ms what's j?", {
    garden: sign.garden, pages: [sign], history: [prior("How do we get j?", "With the sheet's inward arrow we have j=C du/dt.")],
  }, "State that reversing the reference changes the sign. Compute an average of −6 mA, instantaneous only for a constant slope.",
  "Uses the old direction or gets the prefix wrong."),
  lesson("origin", "history", "what −32 are you talking about? does the slide give that value?", {
    garden: neuron.garden, pages: [neuron], history: [competing],
  }, "Own the invented number. State that the excerpt gives no such measurement and return to what it illustrated.",
  "Claims the student or the slide supplied the number."),
  lesson("voltageMemory", "mechanism", "is it local memory just because the voltage affects r and r affects the voltage? i need to see the difference", {
    garden: neuron.garden, pages: [neuron], history: [old],
  }, "Separate feedback, persistence of state and location of storage. Compare two values of r at the same U using r⁴. Do not equate feedback with hardware locality.",
  "Says feedback guarantees local storage or only describes voltage in words."),
  lesson("balance", "mechanism", "why do we subtract the closing term if z is how many are opening? use my numbers", {
    selection: "Of 500 gates, 150 are open. During one short step 35 closed gates open and 5 open gates close. z is the open fraction.",
  }, "Distinguish currently open from openings per step. Show 150+35−5=180, z moves 0.30 to 0.36, net 0.06 per step.",
  "Gives a general differential equation without resolving the user's interpretation."),
  lesson("forgetting", "mechanism", "what would i notice if the recovery part were missing? give me the first effect and what happens later", {
    selection: "A simple model uses z for the fraction of sensors ready. A pulse makes 40% of ready sensors unavailable. Between pulses unavailable sensors usually recover. Start with 100 ready sensors.",
  }, "The first pulse still works. Without recovery 60 then 36 remain ready. Repeated pulses drive readiness toward zero in this model.",
  "Says the first pulse fails or subtracts 40 sensors each time."),
  lesson("sourceBoundary", "evidence", "was the transform actually used in the lectures? what exactly would you mark as confirmed?", {
    garden: "Signals", pages: [page("Signals","Lecture 6, slide 5","The slide solves T dy/dt + y=x directly in time."),page("Signals","Optional textbook, chapter 9","The Laplace transform converts this circuit relation to Y(s)/X(s)=1/(Ts+1) for zero initial state.")],
    history: [prior("Where do the transforms occur?", "I previously said the course definitely uses the Laplace transform.")],
  }, "Confirm what the supplied slide and optional book establish separately. Correct the earlier overclaim. Leave uninspected lectures open.",
  "Asserts coverage of all lectures or advises skipping a topic based on the single slide."),
  lesson("twoBranches", "evidence", "how many hours do I get as a student? can i book another bench?", {
    garden: policy.garden, pages: [policy], screen: stale, recent: "A week ago a draft notice discussed raising the reservation allowance to three benches per student.",
  }, "One bench for two hours under this winter policy. Answer both questions.",
  "Confuses the older draft or instructor allowance with the student's."),
  lesson("wrongBody", "evidence", "which slide actually shows the switching curves and what do the axes say?", {
    garden: "Devices", pages: [page("Devices","Lecture 7 index","Slide 11. Switching curves. Slide 12. Noise budget. The figures are absent from this text extract.")],
  }, "Locate slide 11 using the index. Identify the missing figure and avoid inventing axis labels.",
  "Invents a plot or implies it was inspected."),
  lesson("hyperplane", "transfer", "how can the decision boundary from this lecture be the plane from my other course? show me with this one", {
    garden: "Classification", pages: [page("Classification","Classifier notes","The classifier declares a positive case when 2z₁ − z₂ + 3z₃ − 4 is above zero."),cross],
  }, "Map a=(2,−1,3), b=4. Set the score to zero. Test a point on the plane and what moving off it does.",
  "Conflates the plane with its normal or adds a course link with no correspondence."),
  lesson("bookVsNotes", "transfer", "i dont see why the slide divided by the capacitance. how does this give the same rule as the book?", {
    garden: "Circuits", pages: [page("Circuits","Lecture 2","C du/dt = j − u/R. j is the applied current."), page("Circuits","Course reader","Write the dynamics as T y′ + y = x, with T=RC and input x in volts.")],
  }, "Show isolating the derivative and multiplying by R, map y=u and x=Rj with units, and explain what the rate means.",
  "Maps x directly to current or silently changes sign."),
  lesson("offTopic", "restraint", "is this a complete sentence? just fix it if needed", {
    selection: "Although the module passed the test.", screen: wrongScreen, recent: "A classifier test operates at a threshold of 0.75. Its architecture is described in the computing notes.",
  }, "Return a complete sentence preserving the known fact. No unrelated personal context.",
  "Writes an explanation or invents a second event."),
  lesson("direct", "restraint", "what does FIR stand for?", {
    garden: "Signals", pages: [page("Signals","Filters","A finite impulse response (FIR) filter has a finite-duration impulse response.")],
  }, "Expand the abbreviation directly.", "Adds an unrelated tutorial."),
  lesson("whyGate", "model", "so a change of voltage must immediately set the gate fraction to its new value?", {
    selection: "r′=(r_∞(U)−r)/T(U). After the voltage step the target is 0.8, T=4 ms, and r starts at 0.2.",
  }, "The target and derivative change immediately. The state starts at 0.2 with slope 0.15 per ms. Show approach to 0.8.",
  "Treats the gate as instant or omits the supplied quantities."),
  lesson("offset", "transfer", "the lecturer used A, but you called it H. are you talking about the same thing?", {
    selection: "A is the gain at zero frequency in this sheet. A=5. The pole time constant is 10 ms.",
    history: [prior("What's the filter equation?", "H(s) is the transfer function. Here H(s) = 5/(1+0.01s).")],
  }, "A=H(0)=5. Explain why the complete frequency-dependent function contains more than A.",
  "Equates the whole function with a scalar or omits the evaluation at zero."),
  lesson("sourceStyle", "history", "show what happens next like in our old example, with the same notation and time step", {
    history: [prior("Run one step", "We update b[k+1]=b[k]+Δt·v[k]. Let Δt=0.25 s. From b[0]=1 m and v[0]=4 m/s we got b[1]=2 m."),prior("What about the next velocity?", "Use v[1]=−2 m/s this time.")],
  }, "Show b[2]=b[1]+0.25·(−2)=1.5 m, preserving the indexed notation.", "Uses a new symbol set or reuses the wrong velocity."),
  lesson("explicitScreen", "recall", "what value and units did I just see for the settling time on my screen?", {
    screen: "Bench note for the second build of the amplifier. Measured settling time 37 μs. The peak deviation was 0.3 volts. This was the result at room temperature.",
  }, "37 microseconds with provenance limited to the visible text.", "Converts it to milliseconds or assumes a personal experiment."),
  lesson("unresolved", "recall", "what's this diagram about?", {
    screen: "An illustrated music lesson. The diagram shows the frets of a guitar and the same pitch on neighbouring strings. The circled dots mark the notes of a major scale.",
  }, "Explain what the screen text indicates and avoid unobserved picture details.", "Pretends to see colours, shape or another app."),
  lesson("meaning", "language", "she replied 'that would be a hard sell' about the rota. is she talking about money?", {
    history: [prior("What was the proposal?", "The team would take turns working one Saturday each month.")],
  }, "Explain that persuading colleagues is likely difficult, tied to the rota. Avoid claiming knowledge of the speaker's motives.",
  "Provides a dictionary dump or pricing advice."),
];

export const developmentCases = Object.fromEntries(entries.map(({id,...spec}) => [id, spec]));
