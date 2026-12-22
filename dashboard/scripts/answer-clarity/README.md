# How to check whether Bread explained something well

The [latest validation](validation-review.md) includes the blind comparisons, fresh questions, local history audit, latency and tool equivalence results.

Read the opening as someone who just asked the question. Could they follow it before reading the rest? Then read the last sentence. If it only repeats the answer, cut it. A useful explanation lets the reader handle the next small variation of the problem.

The [teaching and recall review](teaching-review.md) follows questions from a highlight through a worked example and into an essay. It covers a 200-question paired review, a separate 40-question check, multi-turn checks, source reading costs, regressions and how to repeat the measurements.

The [runtime review](runtime-review.md) checks which evidence reaches the model, how often a shorter reply still answers the question, and whether the accelerated Garden search returns the same results. It includes commands for running the comparisons on synthetic data.

The [big picture and continuity review](orientation-review.md) covers changing counts, unfamiliar notation and long Ask Here conversations. It includes the replay commands and the limits of the checks.

## What to listen for

These are illustrative targets for a human review. They are never sent to the model.

| Question | A reply that gets to the point |
|---|---|
| What does hysteresis mean? | A thermostat switches the heat on at 19°C and off at 21°C. At 20°C, is the heat on? It is if the room is warming up from 19°C. If the room is cooling down from 21°C, it's off. That dependence on what happened earlier is called hysteresis. |
| How does a database index work? | Suppose you need one customer's record and you know their email. A database can keep a sorted list of email addresses with the location of each record beside it. Because the list is sorted, a search can rule out whole ranges of addresses at once. That's what makes this kind of index fast. |
| Is −75 lower than −65? It seems bigger. | Yes. Going from −65 to −75 takes you ten units down the number line. What got bigger is the distance from zero. |
| What’s the difference between precision and recall? | A filter flags ten emails and eight really are spam. Its precision is 8 out of 10. If there were twenty spam emails altogether, its recall is 8 out of 20. The eight stay the same. What changes is which group you count them against. |
| How do I freeze the top row in Excel? | On the View tab, choose Freeze Panes, then Freeze Top Row. Scroll down to check that row 1 stays put. |

For a proof or full lesson, check that the answer still explains why each important step follows. A short answer can hide a mistake. For instance, a matrix can send an eigenvector to a negative multiple of itself. An explanation saying the arrow always points the same way would be wrong.

For a follow-up, try “I still don't get it.” Look for a different explanation of the same example, no new cast of characters or unexplained quantities. Check that any Garden reference does useful work at the point where it appears.

## Why these checks

- **Start where the reader is.** A [study of human and AI tutoring](https://www.cambridge.org/sites/default/files/media/documents/AI-vs-Human-Tutor.pdf) found human tutors referred more often to the wider problem and students' prior knowledge. It did not establish a difference in learning outcomes. [Kalyuga and colleagues](https://www.tandfonline.com/doi/abs/10.1207/S15326985EP3801_4) review why experienced readers can find extra guidance unhelpful.
- **Explain in everyday words first.** [Brown and Ryoo](https://ies.ed.gov/ncee/WWC/Docs/QuickReview/teachscience_120408.pdf) found an advantage on an immediate test after a photosynthesis lesson in one fifth-grade class. [Shulman and colleagues](https://journals.sagepub.com/doi/full/10.1177/0261927X20902177) found that technical language made science material feel harder to process even when definitions were available.
- **Show what makes the result follow.** [Britton and Gülgöz](https://eric.ed.gov/?id=EJ436892) studied revisions that fill gaps where the reader must infer a connection. [Research on interesting but irrelevant details](https://eric.ed.gov/?id=EJ1263249) gives a reason to drop decorative stories.
- **Vary the reply with the question.** A [meta-analysis of conversational instruction](https://eric.ed.gov/?id=EJ1036785) found average benefits for retention and transfer. A [comparison of human and model writing](https://pmc.ncbi.nlm.nih.gov/articles/PMC11874169/) found the models tested used denser, more noun-heavy prose across genres. Prefer verbs that show what happens. A check, a proof and a troubleshooting request need different openings.

These studies inform the design. They did not evaluate Breadboard. The November blind review favored the teaching version on eight of eight clear conceptual questions and the ordinary version on eleven of the other fifteen. Those examples helped design the rules, so they cannot validate the new answers independently.

## What makes an answer sound informed?

Look for the fact that settles the question. In [Oppenheimer's experiments](https://onlinelibrary.wiley.com/doi/10.1002/acp.1178), needless verbal complexity lowered readers' estimates of the author's intelligence. [Tenney and colleagues](https://gspp.berkeley.edu/research-and-impact/publications/calibration-trumps-confidence-as-a-basis-for-witness-credibility) found that witness credibility depended on how well confidence tracked accuracy. Bread should use familiar words and say what remains uncertain when that affects the answer.

The editing checks draw on [Humanizer](https://github.com/blader/humanizer/blob/main/SKILL.md), [Humanize](https://github.com/ccf/humanize/blob/main/skills/humanize/references/principles.md) and [Stop Slop](https://github.com/hardikpandya/stop-slop/blob/main/SKILL.md). Keep the writer's voice, cut empty introductions and let the subject determine the structure. A list of banned words can erase a writer's own phrasing. These are editorial heuristics. The external skills never enter the prompt.

For a clarification, compare “What does cadence mean here?” with “I still don't get how that affects distance.” The first needs just the number of steps per minute. The second needs the connection to step length. Taking more steps in a minute gets you farther if your steps stay the same length.

The optional `--suite judgment` in [unslop-ab.mjs](../request-size/unslop-ab.mjs) makes six model calls per selected arm. Use `--arms compact` to check just the current compact instructions. Read the answers saved with `--out` and check these points by hand.

- Six signups out of 120 visitors is 5%. Six out of 80 is 7.5%. The rate increased even though the count stayed flat.
- One fast page load after clearing the cache cannot establish the cause. Ask for comparable measurements.
- A three-minute bus ride beats a ten-minute walk if the extra time is under seven minutes. The twelve-minute deadline gives a separate nine-minute allowance.
- Three single rides cost $10.50. Four cost $14. Only four justify the $11 pass.
- The team update must keep the timeout and the fact that deployment hasn't happened. Watch for a made-up commitment or an editing note copied into the message.
- “No decision yet” is a fact the team needs. Preserve it.

In the 12 December spot check with the compact instructions, Bread calculated both signup rates and both fares correctly. It still described a single page load as faster without a baseline, gave an ambiguous opening recommendation about the bus and repeated “No promises” in the team update. Review the first sentence against the rest of the answer. The automated prose score missed a contradictory opening in an earlier run.

## Regression checks

Run from `dashboard` with the project dependencies installed.

```sh
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types --test tests/reply-kind.test.mjs tests/chat-prompt-budget.test.mjs tests/chat-without-teaching-loop.test.mjs
node --experimental-strip-types scripts/request-size/measure-request-size.mjs --check
```

The first check covers routing, instruction size, prompt placement and streaming. The second measures the shared prompt and eight request types. Both run without a model. The replay script's `gated` arm uses the current cue with a recorded request. Replays send message contents to the selected model, so use synthetic questions for external evaluations.

On 12 December 2026, the same 761 saved questions averaged 13.1 tokens of question-specific guidance, down from 14.4 in the previous version and 51 in the original. Of those questions, 466 received no extra cue. The shared chat instructions grew from 547 to 567 tokens while ChatMock's compact writing rules fell from 594 to 540. Counts use `o200k_base` and exclude generated answers, retrieved text and provider framing. This collection overrepresents longer replies.

The later [technical revision](technical-review.md) brought the shared instructions to 555 tokens and the average extra cue to 12.3 on that same sample, with 465 turns receiving no cue.

## Test whole conversations

For mathematical reasoning, read the [technical review](technical-review.md). The [longer conversations](technical-dialogues.mjs) take 5 to 8 turns each. The model sees only the questions and its earlier replies. The numeric checks run separately and never enter the prompt.

Run the numerical review on saved technical transcripts from the dialogue runner. To require the full technical suite, include `--all` and provide one complete run per conversation, with no overlapping IDs.

```sh
node scripts/answer-clarity/check-technical.mjs --all scripts/answer-clarity/.data/technical.json
```

The checker flags missing numbers, unfamiliar notation and differences above 0.5% for review. Read each flagged answer and check the reasoning even if the expected number appears. An intermediate result can match a reference by accident.

After an interruption, supply `--resume` with the previous synthetic output file, name the interrupted cases and choose a new `--out` file. Keep the model, effort and prompt version fixed. The runner checks the model, effort, recorded questions and routing. It sends saved answers back as history. Only use your own synthetic test files. The runner retries a gateway error once per turn.

The [dialogue review](dialogue-review.md) explains the larger sample and the scoring. Two different checks keep a person's history separate from generated test conversations.

Run the local audit with the path to the live database and the numeric owner ID. It reads non-temporary, unscheduled Terminal and Garden messages in order. It sends nothing and prints aggregates only. The counts include commands, chat events and incomplete exchanges. Long replies and repeated openings are leads to investigate, not automatic failures.

```sh
node --experimental-strip-types scripts/answer-clarity/history-audit.mjs --db <brain.db> --user <id>
```

Preview the list and the number of calls without sending any requests. Give one or more case names to restrict the run.

```sh
node --experimental-strip-types scripts/answer-clarity/dialogue.mjs
node --experimental-strip-types scripts/answer-clarity/dialogue.mjs day gain ions
```

For generated answers, supply a loopback ChatMock endpoint, a model, effort and a new output file. This spends model usage. Running without case names sends the entire suite. The fixture builds a fresh Terminal prompt in an isolated data directory with a small synthetic Super Agent inventory, no personal tone profile and tool use disabled. It needs the ChatMock virtual environment. Each follow-up sees that run's actual earlier replies. On the first turn of a selection case it uses the real highlighted-text prompt builder. Browser tests separately check the selection and nesting interactions.

```sh
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/dialogue.mjs --url http://127.0.0.1:PORT/v1 --model MODEL --effort max --out scripts/answer-clarity/.data/check.json day gain ions
```
