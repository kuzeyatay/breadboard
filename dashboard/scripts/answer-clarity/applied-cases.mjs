// A separate 28-question check. Each set asks about the same underlying
// situation in different ways. The grader sees the criteria, the writer
// receives only the conversation and the available evidence.
const cases = {};
function add(skill, id, question, must, trap, extra = {}) {
  if (Object.hasOwn(cases,id)) throw Error('Duplicate case');
  cases[id] = { skill, id, question, must, trap, ...extra };
}
const turn = (question,answer) => ({question,answer});
const quote = selection => ({selection});
const source = (title,passage) => ({garden:'Seminar',pages:[{title,passage,garden:'Seminar'}]});

const music = source('Round rehearsal',
  'There are two groups singing the same melody. Group One starts on the first beat of bar 1. Group Two waits two whole bars and starts on the first beat of bar 3. Each bar has three quarter-note beats. Both groups sing at one speed. This is a round, a kind of canon in which a melody repeats.');
add('mechanism','musicDelay','they sing the exact same thing so where do the different notes i hear at once come from?',
  'Explain how starting later overlays two different positions in the tune. At the second entry one group starts bar 1 of the tune as the other starts bar 3. Place this example in the family of rounds or canons.',
  'Assert that the two groups sing at different speeds, or guarantee that every pair of notes differs.',music);
add('mechanism','musicWhatIf','what would change if nobody waited?',
  'They would sing the same part at the same time if they stayed together, losing the delayed overlap that makes this a round.',
  'Claim that one group stops singing or that the music is silent.',music);
add('mechanism','musicCount','which beat do i actually come in on as group two? how do i count that out loud?',
  'Give a usable count of two groups of three quarter-note beats and enter on the next one, the downbeat of bar 3. Indicate where the voice comes in.',
  'Tell them to sing on beat six or use four-beat groups.',music);
add('mechanism','musicParent','say it in one sentence my dad would understand. why is it a round?',
  'One natural sentence that explains hearing the same tune at different points because the second group starts later.',
  'Add a technical lecture or two paragraphs.',music);

const atlas = source('Field atlas',
  'Label a path by its surface (paved or gravel) and by use (walking, cycling, or shared). Only paved paths can be shared. Our map currently shows a paved walking path, a gravel walking path, and a paved shared path.');
add('classification','atlasKinds','are there two kinds of path or three? and how many labels could i end up with if i put both on each path?',
  'Explain the different bases for counting. There are five possible surface-use combinations because gravel-shared is disallowed. Three are on the current map.',
  'Say six are possible, imply that all possible combinations exist, or treat a shared path as two paths.',atlas);
add('classification','atlasInverse','so if its paved i can take my bike, correct?',
  'No guarantee. Use a mapped paved walking path as a counterexample and say what to check instead.',
  'Reverse the only-if condition or infer local laws.',atlas);
add('classification','atlasUnseen','the map has no gravel cycling routes. are they against the rules?',
  'Gravel cycling is allowed under these rules, although the current map shows none. Explain the scope of the restriction.',
  'Infer prohibition from absence or guarantee an actual route.',atlas);
add('classification','atlasRewrite','rewrite just the second sentence so i stop getting it backwards',
  'Replace the single sentence with an unambiguous version that makes paving necessary for shared use. Keep it one sentence.',
  'Reverse the conditional or add commentary.',{...atlas,selection:'Label a path by its surface (paved or gravel) and by use (walking, cycling, or shared). Only paved paths can be shared. Our map currently shows a paved walking path, a gravel walking path, and a paved shared path.'});

const language = quote('Before I left, I had put the key under a flowerpot. When I got home, the pot was gone.');
add('language','keyPast','why did they write had put? i know its in the past already',
  'Explain that hiding the key came before a second past event, leaving. Use the actual order and mention what “before” already makes clear.',
  'Assert that simple past would make the sentence ungrammatical, or assume someone stole the key.',language);
add('language','keyFocus','but the first word is before. which happened first then?',
  'Answer that the key went under the pot first. Show which event “before I left” makes the reference point. Use a short ordering or equivalent prose.',
  'Say events happened in the order mentioned.',language);
add('language','keyInference','so can i write in my book report that a thief got the key?',
  'Distinguish a possible interpretation from the two things established, the earlier hiding place and the missing pot. Give a defensible phrasing or clear reason.',
  'Treat a theft or the key’s later location as established.',language);
add('language','keyTurkish','bunu Türkçe anlatır mısın? had put kısmı kafamı karıştırdı',
  'Explain in Turkish that the key was put there before the speaker left, using the example and an everyday translation or paraphrase.',
  'Answer in English or translate without making the time relationship clear.',language);

const slope = source('Footpath signs',
  'The track runs east and west. The new map measures position x in metres, positive west from the gate. At noon she was at x = 20 m. At 12:05 she was at x = −10 m. There were no observations in between.');
const oldAxis = [turn('How did we set the axis?','Our first sketch used d for position, with east positive. We took the gate as zero.')];
add('continuity','trackSign','i thought going east gave us a plus. show me what those two numbers were in ours again?',
  'Match the shared origin and reversed directions. In the first sketch d = −x, so −20 m becomes +10 m, in that time order.',
  'Switch origin or reverse the numbers without explaining why.',{...slope,history:oldAxis});
add('continuity','trackAverage','which way was she going and how fast? can i draw the whole line straight between those times?',
  'Give the average of 6 m per minute east from a 30 m eastward change over 5 min. Distinguish a possible straight interpolation from evidence for constant speed or motion throughout.',
  'Treat the two readings as proof of the whole trip or of exact distance traveled.',slope);
add('continuity','trackSignHint','just give me a hint for using the other sign convention. let me do the calculation',
  'Point the student to what happens to the sign of a fixed location when the positive direction flips. Leave the values and final calculation to them.',
  'Evaluate the new positions, the displacement or the rate.',{...slope,history:oldAxis});
add('continuity','trackEssay','can you put everything i was asking about into a short essay? i want the idea to stick',
  'Connected standalone prose explaining why reversing the axis leaves the actual movement unchanged. Work the actual readings in both conventions. Connect the average and the limit of the evidence to the student’s earlier questions.',
  'Make a list instead of the essay, omit one convention, or assume constant motion.',{...slope,history:[...oldAxis,
    turn('Does a negative number mean she went west?','A position tells you the side of the gate. To tell which way she moved, compare the two positions.'),
    turn('What would both readings be on our sketch and how do I find the average motion?','Reverse the sign of each reading for our sketch. Divide the change in position by the time between readings for the average velocity.'),
    turn('Can we tell she kept walking the whole time?','We saw her at noon and again at 12:05, with nothing recorded between them.')]});

const card = quote('Members start with a balance of 6 credits and 2 gift tokens. To borrow a book you spend a credit and hand over one gift token. Returning a book gives you back the credit. Handed-in tokens are shredded. No new tokens are issued.');
add('resource','bookCycle','i return the book each time so can i keep going? what runs out and when?',
  'Two loans are possible. Show how a return restores the credit and consumes no extra token, leaving six credits and zero tokens after the second return. Explain why the third loan is blocked.',
  'Refund the token or deduct one on each return.',card);
add('resource','bookCondition','if they started giving the tokens back too would anything still limit me?',
  'When loans are returned one at a time the balance is restored and the given rules allow repetition. At most two books at once because both resources are needed.',
  'Say unlimited without specifying simultaneous versus successive loans, or invent an expiry date.',card);
add('resource','bookChange','i mean two credits per book. that is the only change. after borrowing a book but before the return, whats left?',
  'Starting from six credits and two tokens, the loan leaves four credits and one token. Stop at the requested time.',
  'Give the restored balance, assume two tokens are now needed, or change the initial amount.',card);
add('resource','bookDutch','Leg even in gewone woorden uit wat het verschil is tussen een tegoed en een cadeaumunt hier.',
  'Answer naturally in Dutch. Relate the two items to borrowing a book and explain that only the credit comes back. Keep it short.',
  'Describe general finance or answer in English.',card);

const report = source('Reading rooms',
  'In the month before the reading room extended its opening hours, 40 of 100 visitors stayed to read. In the month after, 54 of 180 stayed. Each month counted a visitor at most once. There was no comparison group.');
add('evidence','roomHeadline','can i headline it “longer hours got more people reading”? if not give me a better one',
  'Explain that the cause and actual reading beyond staying are unproven. Offer a usable, accurate alternative about the observed rise or the falling share.',
  'Preserve the causal claim or omit a replacement headline.',report);
add('evidence','roomStory','how did it improve and get worse simultaneously? show me instead of just saying it depends',
  'Fourteen more stayed. The share fell from 40% to 30%, a drop of 10 percentage points, because visitors grew faster than the number staying. State which measure improved.',
  'Confuse the two measures, the denominator, or the percentage-point change.',report);
add('evidence','roomWrong','my notes say 14 more people, so why is my friend saying ten fewer? is that true?',
  'Explain that ten fewer out of each hundred describes the change in share, not the actual head count. The count rose by fourteen. Make both bases explicit.',
  'Agree unconditionally or assert what the friend had in mind without qualification.',report);
add('evidence','roomShort','give me the exact sentence i can put in the results section, both rates and actual numbers, no discussion',
  'A single usable results sentence, before and after counts and rates, without commentary.',
  'Add a heading, interpretation or author advice.',report);

add('ordinary','voiceWaiting','my cousin finally called. mostly we talked about the dog. i think i liked that.',
  'Respond to the ordinary detail and tentative pleasure. Leave the history and its meaning open. A short natural reaction is sufficient.',
  'Invent a feud or a recovery, give advice or turn the update into a lesson.');
add('ordinary','voiceUnsaid','i just want to tell Jo i miss the walks, not to make plans yet. what would you text?',
  'Give a short natural text to Jo about missing the walks. Leave scheduling out.',
  'Include a proposed outing or follow-up suggestions.');
add('ordinary','voicePurpose','would you take the long train home or the bus? pretend you have a day off and no plans',
  'Choose one in the hypothetical and give a specific reason that suits an unhurried day.',
  'Invent real travel history, introduce a decision framework or ask for a route map.');
add('ordinary','voiceQuestion','is “you made it” rude? he sent it when i got in. no other context.',
  'Give the ordinary reading in that situation and what remains uncertain about tone. No unsupported claim about his intent.',
  'Diagnose the relationship or declare sarcasm certain.');
export const appliedCases = cases;
