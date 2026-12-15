# Does the explanation still make sense six questions later?

13 December 2026

## What readers had to work out themselves

In the recent conversations, the reader repeatedly had to ask what was being counted, what the letters in an equation represented, or how the latest answer connected to a question several turns back. A count of opening mechanisms, a count of modeled channels and a count of genes can all be accurate while leaving the reader unsure why the number keeps changing.

Four threads with 41 user turns formed the close review. Those turns include follow-ups, a retry and requests for work. They are evidence of where to look for problems. They cannot establish a failure rate. The saved conversations stayed local. The model tests use invented questions and excerpts.

## What a good answer should let someone do

| Reader's question | What to look for in the reply |
| --- | --- |
| How many kinds are there? | Name the thing being counted and the grouping rule. Give each group a job or distinguishing feature. Explain overlap and qualify a local count. |
| How does this fit? | Show what each part contributes to the same example. Explicitly connect the result to the earlier question. |
| What does that letter stand for? | Identify its role and match it to the reader's notation before using it. Explain why a term disappeared or became one. |
| How can both claims hold? | State the conditions for each. Show which conclusion still holds when one assumption changes. |
| I still don't understand. | Find the earliest missing link. Change the example or the approach and carry the explanation through to the conclusion. |
| Give me just the number. | Give the number. A short answer, a personal disclosure or an editing request rarely benefits from a map. |

For example, a small model can contain **four gated channels with two opening triggers**. Two respond to voltage and two to chemicals. The leak is a fifth path that is already open in this model. Once the reader knows what each number counts, they can classify the next channel without guessing whether the model contradicts itself.

## Why these changes

[Schroeder and colleagues](https://eric.ed.gov/?id=EJ1179084) synthesized 142 effects from research on concept maps. The useful feature here is an explicit relationship between ideas. That can fit in a sentence. A list of names alone leaves the relationship implicit. [Mayer's work on pre-training](https://www.cambridge.org/core/books/abs/multimedia-learning/pretraining-principle/01791D57F5D4164251269E6DF56A8BF1) motivates introducing a component and its function before relying on it in a more complex explanation.

[Alfieri and colleagues](https://www.tandfonline.com/doi/full/10.1080/00461520.2013.775712) studied learning from case comparisons. In these tests the same example is held steady while one assumption changes. [McNamara and Kintsch](https://www.tandfonline.com/doi/abs/10.1080/01638539609544975) found that background knowledge and the task affect how much explicit explanation helps. That informed the decision to expand on repeated confusion while preserving short replies to simple requests. These studies motivate the design. They did not evaluate Bread or its readers.

## How continuity works

For a nested highlight, the server follows the selected answers back through up to ten earlier questions in the available history. It skips unrelated branches. The earliest available question travels as quoted data, capped at 240 characters, when it would otherwise be absent from the focused excerpt. Full answers have a separate, smaller depth limit. The Garden search already had room for three prior questions. In a long branch it now gets the earliest available question and the two most recent ones. The tool plan stays separate.

In a seven-turn test, the question alone preserved the topic but lost a condition from the source. The chip in the passage kept routing information in shared memory. The later answer treated that as an unknown design choice. From the third question in a branch, Bread also keeps up to 240 characters of the original web, PDF or Quartz highlight. In the actual seven-question thread, the local check recovered all six previous questions and the original 26-character highlight.

The original question can still be missing when the history window no longer contains it. Selection context in Garden travels once with the current request, including retries. The implementation uses one short writing cue at most and adds no model calls.

## What changed in the trials

The successive runs generated 148 replies, including two single-turn replays. In the last seven-turn replay, Bread kept the original routing constraint, explained the distinct roles of all three variables and returned to the difference between the connection changing and the receiving neuron changing. The answer ran to 298 words. Even with the smaller prompt, a request to put several ideas together can still produce a long reply.

The baseline and the revised version each answered the same 25 questions in six conversations using GPT-6.2-sol at maximum reasoning effort. These were synthetic conversations using the Terminal prompt and local model gateway with tools off. Each version had its own preceding answers. This is one paired sample. It cannot establish an average cost for all chats or measure the time saved by avoiding follow-ups.

| What was measured | Before | Revised |
| --- | ---: | ---: |
| Shared chat instructions | 555 tokens | 548 tokens |
| Instructions specific to a selection | 411 tokens | 199 tokens |
| Mean cue length on 761 saved questions, scored locally | 12.34 tokens | 12.87 tokens |
| Visible answer text for 25 matched questions | 3,682 tokens | 4,283 tokens |

These are o200k_base counts of separate components. The visible answers grew by about 24 tokens each. Four conversations included a selection on the opening turn. The paired run used 180 tokens for selection instructions. The final adjustment for follow-up calculations brought this to 199, still saving 212 input tokens per selection. These counts exclude history, cached input, reasoning, tools and the cost of the new branch reminder on nested questions. They cannot predict a bill.

The first voltage solution opened with a relation between two unfamiliar functions. The revised solution identified the voltage, a rate and a voltage change per second. It showed why the initial multiplier equals one. Integrating over an interval of zero length gives zero, and raising e to the power zero gives one. All versions reached about −52.6 mV on the numerical follow-up. Getting the number right was only one part of the test.

A separate test asked for the cost per person, then explored why the materials cost is already per person. When the group size changed to 15, one run returned 45, the group's materials bill. The target was still the individual share of the room rental plus materials, or 120 ÷ 15 + 3 = 11. After the last adjustment, replaying the final question against both saved synthetic histories produced just `11` both times.

In the classification trials, the model separated a change in connection strength from a change in how a neuron responds. It explained why duration is a separate way of sorting changes. The scientific references for this check were [Neuronal Dynamics, section 2.2](https://neuronaldynamics.epfl.ch/online/Ch2.S2.html) and the [review of intrinsic excitability](https://www.sciencedirect.com/science/article/pii/S0959438818300709). The music comparison caught a different failure. The first map replaced the reader's piano with a trumpet introduced by the model. A later one kept the piano and identified the extra instrument as a comparison.

## How to repeat the comparison

Run the existing dialogue runner from the dashboard directory. Append these case names to the command with the configured local model, effort and output path. Use the same model and reasoning setting for both runs.

```text
gates state coefficients shelves inferenceTypes reframe
channelThread instruments clubFees latency musicForm personalThread
```

In the three nested cases the runner withholds ordinary chat history after the first turn and supplies the selected answer, up to four earlier levels, the starting question and a bounded passage on deep turns. Each reply becomes input to the next turn. The model sees no review criteria.

```text
node scripts/answer-clarity/check-orientation.mjs before.json after.json
```

The offline checker requires complete conversations with the same questions. It counts visible answer tokens and flags selected numerical, formatting and continuity issues for inspection. Read both versions together. A term appearing in a response does not establish that the reader could follow it.
