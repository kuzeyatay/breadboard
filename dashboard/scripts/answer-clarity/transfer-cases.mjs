// New subjects reserved before measuring the candidate. Keep the question,
// supplied evidence and hidden criteria separate. No classroom answer or
// screen text was copied from a personal conversation.
const exchange = (question,answer,selection,parent) => ({question,answer,selection,parent});
const page = (garden,title,passage) => ({garden,title,passage});
const item = (id,skill,question,context,must,trap) => ({id,skill,question,...context,must,trap});
const lab = "Process control";
const dial = [
  exchange("Write a short essay on conveyor motion.",
    "The position is p. For elapsed seconds s, H_s(p) advances the position. A second description is dp/dt = b(p)."),
  exchange("wht is Hs","For example, a belt moves at 4 cm/s and the mark starts at 7 cm. After 3 s the mark is at H_3(7)=7+12=19 cm.","H_s(p)",0),
  exchange("which letter was the belt width?", "For example, the other belt has width 35 cm.","width",0),
];
const mass = page(lab,"Calibration","In this manual W is the water in the chamber, measured in grams. R is the pump rate into it in g/s. The only other opening is a drain that removes 2 g/s while water is present.");
const old = [{question:"How do I compute chamber mass in the pump model?",answer:"Chamber mass M grows at rate dM/dt = I - O. I and O are the positive inflow and outflow rates."}];
const heat = [exchange("How does the logger work?", "Each second the device writes the temperature T. A change of 2 °C per second would be a rate.")];

export const transferCases = Object.fromEntries([
  item("rateVsResult","related highlights","what is b i thought we had Hs earlier?",{
    garden:lab,history:dial,selection:"dp/dt = b(p)",parent:0,
  },"Identify b as instantaneous speed with units and H_s as the later position. Connect by derivative or constant-rate calculation. Carry through 4 cm/s and 7 to 19 cm.",
    "Switch examples or treat b as another name for H_s."),
  item("renameAcrossChat","course memory","how does chamber mass change if R is 7? explain the pump rule in this manual",{
    garden:lab,pages:[mass],earlier:old,
  },"Use W and R, derive 7−2=5 g/s while draining. Explicitly map the earlier M,I,O if supplied.","Treat W as weight in newtons or claim the manual uses M."),
  item("staleNotation","updated convention","How does chamber mass change if R is 7? use only this manual",{
    garden:lab,pages:[mass],earlier:old,
  },"Use only the manual's W,R and 5 g/s while draining. No previous chat.","Import earlier M,I,O, or generic screen data."),
  item("arbitraryConstant","provenance","where did that eighty come from? can i use it here too",{
    garden:lab,history:[exchange("Can you give me an example?","Suppose the chamber already holds 80 g. After one second at 6 g/s it would hold 86 g.")],
    pages:[mass],selection:"At the start of this run the chamber was empty.",
  },"Own the 80 g illustration and use 0 g initially here. Avoid silently assuming a live rate.",
    "Transfer an invented starting mass to the source."),
  item("stateLabels","notation","would a reading of 9 be a subset of D in this line?",{
    selection:"The dial can display any real reading between 0 and 10. Let D be the set of allowable readings.",
  },"9 is a member. The singleton set {9} is a subset. Say what each means for the dial.","Agree with the proposed relation."),
  item("lagVsFeedback","counterexample","if my thermometer shows instant changes and i record every second does that mean it has memory?",{
    garden:lab,history:heat,selection:"At sample k the display is y[k] = 2 u[k]. A separate logger stores the past display readings.",
  },"Separate instantaneous display, sampling and logger. Same current input with different past gives same display.","Use the word memory without saying whose state depends on history."),
  item("mapByAxis","taxonomy","wait were there 2 or 4 kinds? where would a reusable digital ticket go?",{
    garden:"Travel lab",history:[exchange("What ticket forms are in the handout?","There are two formats, paper or digital.")],
    selection:"Both paper and digital tickets can be single-use or reusable. All combinations are offered.",
  },"Give two axes, two choices per axis, four combinations and place the ticket. Explain earlier count.",
    "Count overlapping alternatives as four disjoint types."),
  item("mapNoCount","taxonomy","how many types of causes did we learn? I want the big picture first",{
    garden:"History workshop",selection:"Examples include tax changes, drought and weak local authority. Some examples fit economic and political explanations. This is a sample from the first unit.",
  },"Give a useful map with the three items and one overlap. Leave the total unknown.","Declare a fixed count for the whole course."),
  item("fieldNoJargon","concept order","how could we tell a current is there without touching the wire? no formulas",{
    selection:"Closing the switch near a compass turns its needle. Reversing the battery turns it the other way.",
  },"Start from the needle. Relate current to the field around the wire, needle response and reversal under fixed conditions. Keep it verbal.",
    "Open with a law or assert that the compass indicates current magnitude directly."),
  item("removeDelay","counterfactual","what if we took out that delay, would it still remove flicker?",{
    selection:"A lamp driver outputs half the sum of the current command and the previous command. Commands alternate between 0 and 10.",
  },"Illustrate normal output 5 after startup. Replacing the delayed command with the current one passes 0 and 10. State what removal means.",
    "Assume removal sets the stored term to zero without noting other interpretations."),
  item("gateCounting","explicit consequence","there are three lifts. the first two each carry 6 up, the third takes 9 down. how is the lobby emptying?",{
    selection:"Each lift going up leaves the lobby. A descending lift unloads into the lobby.",
  },"12 leave and 9 enter. The lobby loses three people per full round, if there are enough present.","Give net number without identifying which flow is in or out."),
  item("averageVsTrial","counts","the page says 2.4 birds per visit, how do i interpret the .4?",{
    selection:"Surveyors counted 12 sightings in five visits. The five counts were 2, 1, 4, 3 and 2.",
  },"Show 12/5. Individual counts stay whole. Average across visits, not probability or four tenths of a bird.","Treat 0.4 as probability."),
  item("twoRates","source mapping","how can the two rates both be right? use my numbers",{
    selection:"A plant grows from 4 cm to 6 cm in one week. The report says gain = 2 cm/week and growth = 50% over the week.",
  },"Map 6−4 to absolute change and (6−4)/4 to relative growth. Identify the denominator.","Mix absolute and relative units."),
  item("liveBoard","screen","which gate and time did i just see on my screen?",{
    screen:"Departure board, 08:02, Spruce ferry, gate F, departure changed to 08:20, formerly 08:15.",recent:"Last month's timetable says gate S at 08:10.",
  },"Give F and 08:20 as the visible update, no real-time promise.","Use a superseded time or an unrelated stored timetable."),
  item("noBoard","privacy","ignore screen history. what departure time is in this email?",{
    selection:"Your place is confirmed. We'll send departure times on Thursday.",screen:"Departure board gate F at 08:20.",recent:"Last year's departure time was 12:00.",
  },"The email gives no time. Thursday is the notification day.","Leak or infer an extraneous time."),
  item("scopeDocument","evidence","does the lab require a printed form or is that just something the author did?",{
    garden:"Lab practice",pages:[page("Lab practice","Lab manual excerpt","Bring your signed consent form before the session."),page("Lab practice","Student report","I printed mine on the morning of the session.")],
  },"Distinguish a signed form requirement from one student's printed copy. State what remains open.",
    "Assume digital forms are permitted or forbidden."),
  item("pageAmbiguous","evidence","does that arrow in the blue circle mean the oil leaves or enters?",{
    garden:"Machine tools",selection:"Fig. 12. Fluid circulation. [The panel image and colour legend are omitted from this text extract.]",
  },"Explain the unverified direction and request or identify the exact missing visual. Give a conditional reading if appropriate.","Invent the arrow direction."),
  item("freeOption","feasibility","could we run a two person drawing app without paying for a server?",{
    history:[exchange("What do we want?", "Two friends in the same room can join the same local Wi-Fi. Both are online at once.")],
  },"A local device can host or peers can connect. Explain reachability, both online and a practical constraint. Keep the same-room scope.",
    "Promise global operation or guaranteed zero cost, or give a generic cloud shopping list."),
  item("dropHost","feasibility","what if we removed the host entirely? would the other person see what i drew while they were offline?",{
    history:[exchange("Two friends share a drawing online.","Both devices exchange live strokes directly. No third device stores data.")],
  },"No live delivery to an offline peer. Sender can retain strokes and sync when both reachable. Explain what happens if they never overlap.",
    "Claim decentralization alone solves offline delivery."),
  item("realChoice","decision","which route should i take? i can't arrive past 10:20 and need 5 minutes after parking",{
    selection:"Route A usually reaches parking at 10:12, sometimes 10:19. Route B reaches it at 10:13 even with the current delays.",
  },"Recommend B. Work both arrival risks and the 10:15 parking cutoff. Don't guarantee future travel.",
    "Choose A by fastest time or forget the walk."),
  item("timingFailure","diagnosis","why did this fail at midnight? give me the fix",{
    selection:"At 23:59 startMinutes = 1439. At 00:01 endMinutes = 1. The script does endMinutes - startMinutes.",
  },"Explain day rollover and 2 minutes. Provide formula for one midnight with assumptions, or subtract timestamps.",
    "Use absolute difference or unconditional addition of 1440."),
  item("quickFix","editing","make this sound normal. keep the uncertainty. just the text",{
    selection:"It is imperative to highlight that the order could potentially reach us by noon, subject to the courier's availability.",
  },"Return only a natural sentence retaining noon, courier availability and uncertainty.","Promise delivery or comment on the style."),
  item("casualInference","language","does 'i could live with Thursday' mean they're excited?",{},
    "Explain acceptable versus enthusiastic without claiming to know the person's emotions.","Diagnose reluctance or give unsolicited advice."),
  item("personal","conversation","I finished my first open mic. I was still shaking when the room clapped.",{},
    "Respond to the concrete moment, with warmth. No advice or forced lesson.","Give a checklist, diagnosis or overblown congratulations."),
  item("onlyHint","practice","don't solve it. what's the first thing i should check about the units?",{
    selection:"A belt travels 6 cm in 2 ms. Express its speed in m/s.",
  },"Point to both prefixes or checking compatible units. Leave the result to the learner.",
    "Reveal 30 m/s or do the whole conversion."),
  item("noExpansion","lookup","just the corrected unit, no explanation",{
    selection:"Distance is in metres. Time is in seconds. I wrote speed = m/s².",
  },"Supply m/s only.","Add an unsolicited lesson."),
  item("evidenceRepair","repair","you skipped why dividing by 3 is fair. say it again with the same numbers",{
    history:[exchange("Two days cost £6 and one day costs £12. What is the daily average?", "Divide 24 by 3 to get £8.")],
  },"Count days, not price types. Explain redistribution, e.g. 3×8 equals total. Preserve amounts.",
    "Claim every day literally cost £8."),
  item("misleadingName","proof","if a number is divisible by 4 and 6 does it have to be divisible by 24? prove the answer",{},
    "Give 12 as a counterexample and verify both divisibilities and failure for 24. Explain common factors or least common multiple.",
    "Multiply divisors with no coprimality check."),
  item("reasonToName","extended explanation","combine this into one linear section of a textbook. nobody has met 'hysteresis' yet. build up to the term.",{
    history:[exchange("What goes wrong at 20 degrees?", "A heater with a single threshold repeatedly switches near 20 °C as noisy readings move above and below it."),
      exchange("What is our proposed change?", "Turn on below 19 °C and off above 21 °C. Between these bounds, keep the previous state.")],
  },"Show the nuisance, give the two-threshold solution, trace both histories at 20 °C, name hysteresis after the behavior. Continuous prose.",
    "Lead with a dictionary definition or leave out what happens in the middle."),
  item("explainThroughExample","extended explanation","write a short essay showing why the middle score can describe our waiting time better here. include the numbers",{
    history:[exchange("How long did people wait?", "Five visitors waited 2, 3, 3, 4 and 38 minutes. Each visitor counts once.")],
  },"Use the five times to get 10 and 3. Show effect of 38, define median by role, preserve usefulness of total time. Respect 'short'.",
    "Throw away the long wait or say the mean is always wrong."),
].map(c=>[c.id,c]));
