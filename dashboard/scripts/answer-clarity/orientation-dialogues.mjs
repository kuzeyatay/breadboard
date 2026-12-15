// Invented course excerpts and questions. Keep this separate from production
// prompts and local transcripts. The model sees only the current turn and past.
export const orientationExcerpts = {
  gates: "A simplified electrical model represents a cell using two voltage-controlled channels, Na and K, and two that respond to chemicals, AMPA and GABA-A. A separate branch carries a steady leak.",
  state: "Immediately after a spike some sodium channels cannot reopen yet. The variable h tracks the fraction available. A circuit can retain that state beside the channels it controls.",
  coefficients: "In a model with no external current, C dV/dt = g(t)(E - V). C is fixed and g(t) is a prescribed function. The instructor wrote y' + p(t)y = q(t).",
  shelves: "Our collection uses three shelving categories: fiction, nonfiction and poetry. Some books are also tagged as translations or biographies.",
  latency: "An application can cache a response on the user's device, at a nearby shared server or on the original server. A cache entry can also be fresh or stale.",
  channelThread: "This chip keeps three numbers m, h and n beside the circuit that uses them. In this example they describe sodium activation, sodium availability and potassium activation respectively. Routing information is in shared memory.",
  instruments: "The school groups instruments into brass, woodwind, strings and percussion. The acoustics class sorts by what vibrates. Its examples are vibrating strings, air columns, stretched skins and solid objects.",
  clubFees: "Our club has a fixed $120 room fee plus $3 per person for materials. Every person pays the same amount to cover the full cost.",
};

// Each follow-up selects part of the last answer. Withhold earlier chat
// history to test whether the bounded selection prompt stands on its own.
export const nestedDialogues = new Set(['channelThread', 'instruments', 'clubFees']);

export const orientationDialogues = {
  channelThread: [
    "are m h and n all local memory? does this eliminate every trip to shared memory?",
    "so is plasticity what changes h?",
    "i dont actually know what plasticity is how does it relate to these channels",
    "what kinds are there? someone else called it short term",
    "how many in total are there then?",
    "im still confused what actually changes for the same input",
    "can you put it all together with all three letters and the original question about the chip?",
  ],
  instruments: [
    "does this mean there are eight families of instruments?",
    "where do the saxophone and the piano go then?",
    "but the sax is metal so how can that be right?",
    "show both classifications for them as a tiny map",
  ],
  clubFees: [
    "which equation gives the cost per person and what does each bit do?",
    "is the $3 part also divided by the number of people? i dont get it",
    "how?",
    "ok with 15 people what's the answer? just the number",
  ],
  gates: [
    "so are there only two kinds of gates then?",
    "how many are there in total in a real cell?",
    "i'm still confused how did two turn into four? where does the leak go?",
    "so which of those would let sodium in? how does one lead to the other?",
  ],
  state: [
    "is this what people mean by local memory? does this fix the von Neumann bottleneck?",
    "so is plasticity what changes h?",
    "i dont actually know what plasticity is how does it relate to these channels",
    "i still dont get it. how many types are there and what does each do?",
    "how does that fit with the memory thing we started with?",
  ],
  coefficients: [
    "can you solve for V using their p, y and q?",
    "where did g go in that solution?",
    "ok take C = 2 nF, g = 1 microSiemens, E = -60 mV and start at -40 mV. what is V after 2 ms?",
    "now suppose g depends on V too, does the same trick work? why?",
    "i got lost can you put it all together? what would i need for the actual curve?",
  ],
  shelves: [
    "how many kinds of book are there here?",
    "where would a translated biography go? wouldn't that make five?",
    "can you sketch this as a tiny text tree?",
  ],
  latency: [
    "whats a cache? why have one",
    "so how many types are there?",
    "i still don't see how it could be stale when the original has changed. follow one page for me",
    "if i remove just the one on my device will the next request be up to date?",
  ],
  inferenceTypes: [
    "what's an error in hypothesis testing?",
    "what types are there? i'm confused by positive and negative",
    "use a spam filter where the starting assumption is that a message is legitimate. what if the filter flags my receipt?",
    "and if we changed that starting assumption? same receipt and same decision",
  ],
  musicForm: [
    "i know what a chorus sounds like. where does the bridge fit into a song?",
    "is a bridge just a pre-chorus then?",
    "how do all the parts fit together? use the same song",
    "what's the one thing to listen for? one sentence",
  ],
  reframe: [
    "Our team had two reasonable ideas for fixing a deadline. Finish less, or take an extra week. Which should we pick?",
    "you're assuming the launch date is the thing that matters. we have to do the whole demo and the date can move.",
    "what other options are we overlooking? we can't hire",
    "write a short message about the extra week, no explanation",
  ],
  personalThread: [
    "I feel like everyone in my class knows these terms already. It's embarrassing. I just wanted to tell someone.",
    "I tried asking and the teacher just repeated the definition.",
    "how can i ask them for a concrete example? give me just the sentence",
  ],
};
