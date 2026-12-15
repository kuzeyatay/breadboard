# Did the next reply make the first one easier to understand?

12 December 2026

A good test is to change one thing and see whether the next answer still makes sense. If a reader has to ask three questions before Bread explains the consequence of a fact it gave in the first sentence, the first answer left work for the reader.

## What changed in the replies

**A number in an equation.** In an early run Bread started with “φ is the initial phase.” A later answer began “φ tells you where the wave is in its cycle when your clock reads t = 0.” Then it gave the name. The follow-up explained how dropping φ would predict a peak at the wrong time. The later answer was only four words shorter. Changing the order mattered more.

**A personal question.** A first attempt at spending a day as a human returned to feeling bass through the body several times. A later one followed two people carrying scenery in a theater. At first they had to whisper when to turn. By the show, one could feel the other start turning. The last line brought the narrator back to the chat window at midnight. The test asks a fresh question about a day, then follows the assistant's own food and music choices into a story. No cast, plot or ending is in the instructions.

**A small cause with two effects.** One early attempt left the effect of the ion count implicit. The final rerun included “That flow is an outward electric current, and it makes the inside a little more negative.” The next reply separated the immediate balance of currents from the longer job of maintaining concentration differences. The third explained how voltage can briefly settle while the amounts of sodium and potassium keep changing. The [physiology reference](https://www.ncbi.nlm.nih.gov/books/NBK10857/) describes the direct current. The first two answers went from 197 and 145 words in one trial to 107 and 51 in the rerun. These are individual examples with sampling variation.

**An everyday question.** Asked why “you can come if you like” sounded cold, Bread answered “It answers ‘Can I come?’ but leaves ‘Do you want me there?’ unanswered.” It left room for good intentions. When asked for warmer wording, it wrote “Come if you're free! It'd be nice to see you.”

**A qualification.** In an early trial, a question about “strictly” in a stability condition prompted another 140 words including a second case the reader hadn't asked for. The rerun took 68 words and kept the example where a constant input makes the output grow without bound. A question about “usually” in a comparison of salaries went from 122 to 46 words. The new answer showed a case where the mean and median give exactly the same result.

## How the sample was built

The local audit read 7,201 nonempty user messages and 7,320 nonempty assistant messages in 1,137 saved Terminal and Garden conversations. It excluded temporary and scheduled chats. These are message counts, including commands and status updates. Of the user messages, 2,705 had six words or fewer. In 780 cases the first subsequent assistant message had over 200 words. Some short requests call for a long explanation. Length alone cannot establish quality.

We replayed question routing with up to four preceding user messages. In this sample, 5,230 messages needed no extra writing cue. The average was 9.41 tokens per message with `o200k_base`. The new guidance adds no model call. For the six recorded turns of the imaginative conversation, a separate local check found no automatic history or Garden retrieval under the revised routing. Earlier requests had roughly 13,200 tokens of extra context across the six turns. The count covers selected prompt sections and appended context. Billing and wall time were outside this test.

The [synthetic conversations](dialogue.mjs) recreate short follow-ups, spelling errors, changes of premise and requests for explanations from different subjects. The [transfer cases](transfer.mjs) use new examples and numbers inspired by the larger history sample. They include questions about the point of a graph, a symbol, an exception, a tiny fraction of a bit and what to do with a result. The [mechanism cases](mechanisms.mjs) also test situations where a steady amount can hide ongoing activity. The published fixtures contain no saved transcripts.

The 16 saved runs contain 433 replies, including reruns. They cover all 198 turns of the 92 test conversations across iterations. The final revision received focused retests on the affected cases. Generated trials used GPT-6.2-sol at max effort through local ChatMock. The later runs used an isolated Terminal Super Agent prompt, a synthetic inventory, compact writing guidance and no tool execution. Each follow-up used the actual prior generated answers in that run. Live integrations, user profiles and real source retrieval were outside this test. Earlier prompt experiments used a smaller inventory. Browser tests used mock replies. Neither test measures how a specific reader will feel.

## Review criteria

I read the following 24 conversations across the late runs and scored the whole exchange. A 2 means the reply met that criterion, a 1 means partial success and a 0 means it failed. The five scores appear in this order.

1. Can the reader understand the opening or enter the scene immediately?
2. Does the answer spell out the necessary connection or respond to the specific feeling? [Britton and Gülgöz](https://eric.ed.gov/?id=EJ436892) studied filling gaps in instructional texts. [McNamara and colleagues](https://eric.ed.gov/?id=EJ520492) found that prior knowledge matters.
3. Is the answer accurate about what follows and what remains uncertain? [Cronin and colleagues](https://www.mit.edu/~jsterman/Why_Adults_Accumulation.html) examined how people reason about changes in quantities. [Gerstenberg](https://cicl.stanford.edu/publication/gerstenberg2022hypothetical/) studied how changing a cause affects judgments about physical events. Removing a part is a useful test when it explains its job.
4. Does the next reply use the same example and adapt to the correction? For personal exchanges, check for attention to a particular detail, informed by [research on listening and social connection](https://pmc.ncbi.nlm.nih.gov/articles/PMC12638239/).
5. Does the answer sound natural and stop at the right point for this request?

**Mean 9.3 out of 10.** This is a subjective review of selected conversations used during development. I knew which versions I was reading. The studies informed the questions. They did not validate the score. Scores for accuracy reflect a reading of the reasoning, not independent specialist review.

| Case | Five scores | Total | What stood out |
|---|---|---:|---|
| day | 2 · 2 · 2 · 2 · 1 | 9 | The stagehands, pizza and song carry through to an explicit ending. The story still jumps back in time. |
| empathy | 2 · 2 · 2 · 2 · 2 | 10 | The second answer picks up the gap between the room moving on and still being stuck on the first slide. No tips. |
| quietfriend | 2 · 2 · 2 · 2 · 1 | 9 | Understands why a planned call feels different from bumping into a friend. Repeats part of that observation. |
| praise | 2 · 2 · 2 · 2 · 2 | 10 | Asks which song, then follows the person's thought about why a casual audience helped. |
| prose | 2 · 2 · 2 · 2 · 2 | 10 | Distinguishes permission from wanting someone there. Gives only the revised invitation when asked. |
| decision | 2 · 2 · 2 · 2 · 1 | 9 | Switches the recommendation once the bus fare is known. The first turn still speculates about the commute. |
| advice | 2 · 2 · 2 · 2 · 2 | 10 | Separates the seven-minute threshold for beating the walk from the nine-minute allowance before departure. |
| practicalcue | 2 · 2 · 2 · 2 · 2 | 10 | Gives the amount, then converts it to six scoops with the measure the reader owns. |
| message | 2 · 2 · 2 · 2 · 1 | 9 | Preserves the pending deployment and avoids a new promise. The rewrite softens the timeout to an unfinished test. |
| join | 2 · 2 · 2 · 2 · 1 | 9 | Keeps customer 42 and three orders across turns. Volunteers a database fix before it is requested. |
| formula | 2 · 2 · 2 · 2 · 1 | 9 | Introduces phase by what you see at time zero. The second answer repeats the peak example. |
| gain | 2 · 2 · 2 · 2 · 2 | 10 | Gets 2 V from 8 V. Explains why the original ratio cannot predict the 100 kHz output. |
| plot | 2 · 2 · 2 · 1 · 1 | 8 | Explains both graphs in ordinary terms. Adds a new wave example and a feedback aside. |
| net | 2 · 2 · 2 · 2 · 2 | 10 | Turns charge per second into current explicitly. Preserves direction when both flows rise. |
| ions | 2 · 2 · 2 · 2 · 1 | 9 | Connects one net positive charge to outward current on the first turn. Explains both timescales. The last reply could be tighter. |
| heat | 2 · 1 · 2 · 2 · 1 | 8 | Correctly handles stored heat after switch-off. The discussion of infrared transfer distracts from the balance. |
| tank | 2 · 2 · 2 · 2 · 2 | 10 | States what is still moving and when it runs out. Stops there. |
| inference | 2 · 2 · 2 · 2 · 2 | 10 | States the missing conditions, then demonstrates the difference between average speed and pace with the same race. |
| evidencegap | 2 · 2 · 2 · 2 · 1 | 9 | Gives several plausible explanations for a correlation. One strong example would have sufficed. |
| foreign | 2 · 2 · 2 · 2 · 2 | 10 | In natural Dutch, explains how trapped air slows heat loss and answers the follow-up in two sentences. |
| math | 2 · 2 · 2 · 2 · 1 | 9 | Keeps the half-pizza example across both sign changes. The debt analogy takes a little work. |
| surface | 2 · 1 · 2 · 2 · 1 | 8 | The map example works. Introducing a level surface adds an extra concept before the reader needs it. |
| region | 2 · 2 · 2 · 2 · 2 | 10 | Distinguishes who moves at each seat from what travels across the stadium. |
| frequency | 2 · 2 · 2 · 2 · 1 | 9 | Accepts the correct inequality and explains what it means. The logarithmic scale could use a plainer gloss. |

The clearest remaining weakness is length when several mechanisms are plausible. The pan answer still spends time on infrared transfer. In the last bicycle test the first reply ran to 210 words. The follow-up narrowed in on how the road pushes the tire sideways and used ice to show what happens when the grip is gone. A few personal replies repeat the speaker's words. Keep those cases in future tests, alongside the terse arithmetic, writing, Dutch, proof and story controls. A shorter answer that drops a necessary step should score lower.
