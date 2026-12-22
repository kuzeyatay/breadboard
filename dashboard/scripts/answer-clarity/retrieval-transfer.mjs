// Separate from the 51 historical questions. Pick a reference title and
// scope before running the comparisons. A match measures page recall only.
// Some libraries contain other perfectly good explanations of the idea.
export const lookupTransfer = [];
function subject(target, cases) {
  for (const [question, title, active = target] of cases)
    lookupTransfer.push([active, question, title, target]);
}

subject("math-1", [
  ["What is the direction that a matrix stretches without turning it called?", /Eigenvectors?/i],
  ["If a map loses two dimensions, what does that tell me about its rank and the dimension of the kernel?", /Rank.Nullity/i],
  ["How do i find the shadow of a vector on a line by projecting it at a right angle?", /Orthogonal Projection/i],
  ["My measurements contradict each other. Why do the normal equations give the least squares solution?", /Least Squares|Normal Equations/i],
  ["Which matrix lets me change coordinates from one basis to another?", /Change of Basis/i, "math-2"],
]);

subject("math-2", [
  ["what changes when i switch a double integral over a disk to polar coordinates", /Double Integrals in Polar/i],
  ["why hold the other variables fixed to take a partial derivative", /Partial Derivatives/i],
  ["how does a Taylor series turn local derivatives into an approximation", /Taylor/i],
  ["How do I describe the same curve using a different parameter?", /Curves and Parametrizations/i],
  ["why use cylindrical coordinates for a tube but spherical coordinates for a ball?", /Cylindrical and Spherical/i, "electromagnetism-1"],
]);

subject("neuro-comp", [
  ["What physically starts the spike at the threshold in a cell membrane?", /Spike Initiation|Threshold Dynamics|Voltage.Gated Ion Channels|Action Potential/i],
  ["why is a second action potential hard to trigger right after the first one?", /Refractoriness|Ion.Channel Stages/i],
  ["how do neighboring cells suppress each other and sharpen a contrast?", /Lateral Inhibition/i],
  ["when a voltage changes, what makes an ion channel actually open or close?", /Voltage.Gated|Ion.Channel Kinetics/i],
  ["what steps carry a signal across a chemical synapse?", /Chemical Synaptic Transmission/i, "signals-and-systems"],
]);

subject("ec-2", [
  ["how does increasing the collector voltage change the effective base width in a transistor", /Early Effect|Base.Width Modulation/i],
  ["how can the input of an inverting amplifier be at ground without a wire to ground", /Virtual Ground/i],
  ["why does adding an emitter resistor reduce the gain in a common emitter stage", /Emitter Degeneration/i],
  ["how do I work out MOSFET transconductance at a fixed drain current", /MOSFET Transconductance|Transconductance of a MOS/i],
  ["why does negative feedback make the gain less sensitive to component changes", /Negative Feedback|Gain Desensitivity/i, "math-1"],
]);

subject("telecom-1", [
  ["What does a closing eye diagram tell me about the neighboring symbols?", /Eye Diagram/i],
  ["How does switching base stations work during a call?", /Handover/i],
  ["why does the signal get weaker with distance in a log distance model?", /Path Loss/i],
  ["multipath makes one symbol run into the next one. why?", /Inter.?symbol Interference|Multipath Channel/i],
  ["How do I read a PSK constellation diagram?", /Constellation/i, "physics-for-ee"],
]);

subject("electromagnetism-1", [
  ["how do i combine the electric fields from several charges at the same point?", /Superposition/i],
  ["which way does a moving charge get pushed by a magnetic field?", /Magnetic Force|Lorentz Force/i],
  ["why is there a displacement current between the plates of a capacitor?", /Displacement Current/i],
  ["how does charge motion translate into electric current per unit area?", /Current Density/i],
  ["how do I get the magnetic field of a short wire segment with the Biot Savart law?", /Biot.Savart/i, "signals-and-systems"],
]);

subject("signals-and-systems", [
  ["why do different frequencies look identical after sampling in discrete time?", /Alias|Sampling Theorem/i],
  ["If I delay the input should the output be delayed by exactly the same amount?", /Time Invariance/i],
  ["why does a causal FIR filter only need present and past samples?", /Causal FIR/i],
  ["what coefficients come out when I feed an impulse to a finite impulse response filter?", /Impulse Response of an FIR/i],
  ["what does the sampling theorem require for ideal reconstruction?", /Sampling Theorem|Ideal Reconstruction/i, "math-1"],
]);

subject("physics-for-ee", [
  ["how does the width of one slit affect its diffraction pattern?", /Single.Slit|Diffraction Pattern/i],
  ["why does light bend toward the normal when it enters glass from air?", /Snell|Refraction/i],
  ["how can a standing wave have points that never move", /Standing Wave/i],
  ["why is a small periodic force so effective at the natural frequency of a bridge?", /Resonance/i],
  ["what angle of incidence gives complete polarization on reflection?", /Brewster|Polarization/i, "telecom-1"],
]);
