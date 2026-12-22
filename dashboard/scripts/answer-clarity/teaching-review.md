# Does the answer resolve the question that led here?

For the subsequent comparisons and the current limitations, see [answer quality and runtime checks](validation-review.md).

Imagine that an occupancy display reads 20 at noon and 20 a minute later. Did anyone enter?

> We can't tell. If seven people entered and seven left, the display would read 20 again because 20 + 7 − 7 = 20. It would also read 20 if nobody moved. If all seven came in first, there were 27 people inside for a while. The two readings tell us how many people were there at those two times.

The distinction between the reading and the change in the reading matters. An earlier test answer did the arithmetic correctly and then called the reading a change. A grader that checks for a formula alone would miss the mistake. This example is a hand-written target. Bread never sees the target or the scoring keys.

See also the [runtime review](runtime-review.md) for subsequent checks on model switches, long selections, source reads, everyday questions and the optional Rust reader.

## What changed in the conversation

| What the reader needs | What to listen for |
|---|---|
| An unfamiliar idea | Give it a job in a situation the reader can picture. Name it when the name helps. |
| A classification | Choose a basis for counting. Put the reader's example in it. Explain why an earlier count might have been smaller. |
| A missing step | Keep the symbols. Show the substitution, signs and units. Say what the result measures. |
| A mechanism | Name the direct effect as well as what it sustains. If removal clarifies the role, distinguish the immediate change from what happens later. |
| A repeat question | Explain the rule again on the same example. Address the word, assumption or step the learner is still questioning. |
| A lesson or essay | Build the argument around the original problem. Each step should give a reason to take the next. Bring earlier difficulties into the prose where they arise. |
| A revision | Return the requested draft. Keep the existing setup and untouched text. Verify gaps from an earlier review against the source. |
| A hint, quick fact, decision, personal message or ordinary conversation | Respect the scope. A hint leaves work to do. A text message can simply be the text. |

Bread picks at most one writing cue locally. Most instructions are shared. There is no separate model call to classify, plan or rewrite the answer. A short question gets a soft length target. A worked lesson, requested proof, essay or exact format can take the space it needs.

The selected material comes first. A prior answer can explain the change of symbols. It can also be wrong. The reader who chooses a new starting example should never get an older example on the strength of a topic match alone. A new essay may draw on connected questions from several highlights, while an individual highlight keeps its own thread. A switch of subject, a request to restrict sources or an unavailable answer should change the context Bread uses.

## Evidence behind the choices

- Readers with little background can benefit from more explicit connections in a text. Effects vary with the learner and the test. This motivates spelling out the missing link and letting a quick answer stay quick. [McNamara and colleagues](https://www.tandfonline.com/doi/abs/10.1207/s1532690xci1401_1) and a [review of background knowledge and comprehension](https://www.tandfonline.com/doi/full/10.1080/02702711.2021.1888348) describe that interaction.
- In [125 hours of physics tutoring](https://www.tandfonline.com/doi/abs/10.1207/S1532690XCI2103_01), learning was associated with moments when a learner got stuck or expressed uncertainty. We use a follow-up to locate the difficult step. If the student asks for an essay, that step deserves a place in the argument. The observation gives no reason to manufacture difficulty.
- In a [study of revisions to 70 student essays](https://www.jowr.org/jowr/article/view/657), adding substantive detail and making the links clearer each improved expert ratings. Combining them helped more than improving the links alone. Our essay checks ask both whether the reader's original problem is resolved in detail and whether the argument leads naturally to that resolution.
- A [review of 45 school studies on text structure](https://eric.ed.gov/?id=EJ1105625) found benefits for understanding explanatory texts. Effects on general reading comprehension were small and inconsistent. We test which structure suits a question, such as a comparison, a sequence of causes or a family of related cases. A heading or an ordered list alone earns no credit.
- Even experienced readers can confuse what flows in with the amount stored. [Cronin, Gonzalez and Sterman](https://mitmgmtfaculty.mit.edu/jsterman/whydontwelleducatedadultsunderstand/) tested this with accumulation problems. We test equal readings, changes of composition and a process that ends when its supply runs out. The explanation needs to say what the number measures and why each contribution has its sign.
- [Comparing two equation methods](https://eric.ed.gov/?id=EJ772031) supported procedural flexibility in a classroom experiment. [Comparing cases](https://groups.psych.northwestern.edu/gentner/papers/GentnerLoewensteinThompson03.pdf) also helped novices transfer a negotiation principle. Bread maps the same parts and quantities across two descriptions and checks exactly where the comparison stops working.
- [An eye-tracking study of eighth graders](https://research-portal.uu.nl/en/publications/connectives-as-processing-signals-how-students-benefit-in-process/) found benefits from words that signal how nearby statements relate. The requested link can fit in a clause. For example, five refunds reduce the count because those tickets are available for sale again.
- [Oppenheimer's experiments on perceived intelligence](https://richardcolby.net/writ2000/wp-content/uploads/2017/09/Oppenheimer-2006-Consequences-of-Erudite-Vernacular.pdf) caution against using unnecessarily complicated words. We look for a clear prediction, a check with the actual numbers or a distinction that changes the answer. The [Humanizer checklist](https://github.com/blader/humanizer) also suggests removing stock openings and formulaic contrasts. That checklist is an editing aid.
- A [meta-analysis of worked math examples](https://doi.org/10.1007/s10648-023-09745-1) supports showing a complete worked move. [Wittwer and Renkl](https://eric.ed.gov/?id=EJ906661) found limited additional gains from piling explanations onto examples. Show what changes in the learner's own example and stop once the question is settled.
- Connect the picture, calculation and meaning explicitly. The [multiple representations principle](https://www.cambridge.org/core/books/abs/cambridge-handbook-of-multimedia-learning/multiple-representations-principle-in-multimedia-learning/76814DA96D4A361FB5EDC055B46B3764) motivates that check. A [physics classroom comparison](https://doi.org/10.1016/j.learninstruc.2021.101524) found similar outcomes in either order. There is no mandatory story or concrete-first sequence.
- A [classroom meta-analysis of distributed practice](https://pubmed.ncbi.nlm.nih.gov/40564553/) supports revisiting material over time. [Research on retrieval practice](https://pubmed.ncbi.nlm.nih.gov/33683913/) helps motivate letting a learner finish a problem when they ask for a hint. Repeating an answer immediately and recalling an idea after a delay are different activities.
- A [human brain imaging study](https://pubmed.ncbi.nlm.nih.gov/20617892/) measured recognition of repeated faces. Its conclusions have a narrower scope than learning a technical subject through chat. A [critical review of structural plasticity](https://pubmed.ncbi.nlm.nih.gov/22484409/) describes the limits of interpreting changes in brain images. This evaluation measures answer quality. It cannot establish changes in memory retention or brain structure.

## Local history audit

The December 2026 replay covered 7,124 user requests in 1,084 active conversations, including 2,284 inline questions. It paired 5,889 completed answers by client ID. Repeated and interrupted requests are possible. The audit excludes sensitive material, private temporary sessions and background work. It records counts, without saving transcripts in the repository or sending them to a model.

The detector found 52 essay or rewrite requests. Of the 32 with an earlier completed exchange, 28 followed at least two distinct answered questions. Across the six most recent answered turns, 18 followed a highlight, 15 a check or definition, 14 earlier writing, 13 an explicit difficulty and 10 a question about motivation. These overlap. A request to turn a discussion into an essay often arrives after the learner has already identified the hardest step.

Writing guidance and same-thread continuity together averaged 25.2 input tokens per request. The median was 0, the 95th percentile 120 and the maximum 273. This is the entire local cue, including guidance already present in the previous version. The history portion averaged 6.8 tokens and appeared on 510 turns. Those figures exclude the shared system prompt, the conversation itself, cross-chat retrieval, source material and tools.

In a separate sample of 109 completed study answers from 16 recent chats, 96 included a screen or recent-activity block. Reapplying the relevance gates to those historical blocks left three potentially eligible. Excluded text averaged about 961 tokens per request across the 109. Of 85 cross-Garden postscripts, 56 accompanied a question now classified as local. These are estimates based on saved request sections. The replay cannot predict exact future requests or charges.

## Paired answer review

The problem and the expected reasoning are set before asking for a reply. The writer never receives a model answer. The comparison separates source retrieval from writing, following the distinction in [RAGChecker](https://proceedings.neurips.cc/paper_files/paper/2024/hash/27245589131d17368cccdfa990cbf16e-Abstract.html). [MRBench](https://arxiv.org/abs/2412.09416) similarly motivates checking whether feedback identifies and locates the learner's mistake. These are local adaptations. They do not measure results on the published benchmarks.

### First comparison

We compared the earlier writing and context policy saved at the start of this work with the revised policy on the same invented questions and available evidence. The two arms could select different context. Each used a synthetic Terminal fixture and disabled tools, with one answer per question from `gpt-6.3-astra` at medium effort. A separate model, `gpt-6.2-sol` at medium effort, saw the question, context, per-case expectations and anonymized answers. Presentation order varied by pair. No answers from real chats were sent for judging.

The rubric borrows case-specific checks from [TutorBench](https://arxiv.org/abs/2510.02663), separates correctness from teaching as in [MathTutorBench](https://aclanthology.org/2025.emnlp-main.11/), and tests updates, distractors and abstention as in [LongMemEval](https://arxiv.org/abs/2410.10813). The questions and scores below belong to Breadboard's own test set.

| Sample | Questions | Passed all five before | Passed all five after | Preferred revised / tied / preferred earlier |
|---|---:|---:|---:|---:|
| Development | 81 | 49 | 67 | 34 / 35 / 12 |
| Earlier exam subsequently used for development | 32 | 24 | 25 | 8 / 18 / 6 |
| Questions leading to a draft | 12 | 6 | 9 | 7 / 4 / 1 |
| Continuity and source priority | 12 | 5 | 8 | 7 / 2 / 3 |
| Fresh questions | 32 | 29 | 30 | 6 / 22 / 4 |
| **All** | **169** | **113** | **139** | **62 / 81 / 26** |
| Essay-related subset, including controls | 15 | 6 | 13 | 9 / 5 / 1 |

The five checks were coverage of the request (136 → 153), correctness (162 → 167), grounding (153 → 160), a clear reasoning step (160 → 167) and fit to the reader (149 → 161). Forty answers moved from a missed check to passing all five. Fourteen moved the other way.

**The fresh set was inconclusive.** Reversing the answers kept 28 of 32 verdicts, including ties. One pair switched winners. Reversed preferences were 4 / 23 / 5 and all-five passes were 31 → 30. The larger gains on development questions are useful regression evidence. They give a weaker estimate of what to expect on new subjects. This was an automated comparison, with no learner outcome test or independent human grading.

The rubric also has limits. For example, an answer that derived 2.4 birds per visit as 2 + 2/5 explained the fractional part correctly but lost a point for omitting the direct division 12/5. In another case the model reused an invented rate without saying the result depended on it. That is a substantive error. Both scores remain in the table.

In a separate test, adding targeted earlier context changed 20 of 24 prompts. All-five passes on those 20 went from 10 to 19, with 65 extra input tokens on average. Two of four unchanged prompts still drew different preferences. Sampling variation matters.

### Expanded comparison

We retained those 169 cases, added 31 reading and follow-up cases and checked the policy again using the same two models. We reused an earlier answer when the full request, model, effort and question matched the next run. The same rule applied to the judging input. This measures a set of paired samples, with one answer per question per policy. Some questions helped refine the policy. There are no independent new learners here.

A reviewer initially penalized a writer for calling a selection a PDF excerpt. The test writer really was given a PDF excerpt. We corrected the review input to identify the origin of each selection, including those from previous assistant replies. That changed some comparisons, including judgments of the earlier policy. The first and expanded tables should be read separately.

| Sample | Questions | Passed all five before | Passed all five after | Preferred revised / tied / preferred earlier |
|---|---:|---:|---:|---:|
| Development | 81 | 51 | 72 | 34 / 37 / 10 |
| Earlier exam | 32 | 23 | 27 | 9 / 17 / 6 |
| Questions leading to a draft | 12 | 6 | 9 | 7 / 4 / 1 |
| Continuity and source priority | 12 | 5 | 12 | 9 / 3 / 0 |
| Former fresh set | 32 | 28 | 30 | 9 / 20 / 3 |
| Reading and follow-up | 31 | 13 | 27 | 15 / 14 / 2 |
| **All** | **200** | **126** | **177** | **83 / 95 / 22** |
| Essay-related subset, including controls | 15 | 5 | 13 | 10 / 4 / 1 |

Across 200 questions, 58 went from missing at least one check to passing all five, and seven changed in the other direction. Both passed on 119 and both missed at least one check on 16. The individual counts were 155 → 189 for coverage, 190 → 197 for correctness, 183 → 194 for grounding, 191 → 200 for a clear reasoning step and 175 → 196 for fit. The reasoning check also passes direct replies that call for no explanation. A perfect count on that measure doesn't establish perfect explanations.

Some regressions were substantive. One delayed controller was assigned a startup value without specifying what had been stored. A recommendation prioritized speed even though the reader had not stated a priority. Another response illustrated a further change in scale after the requested example had settled the issue. The grader also varied with order. On the former fresh set, reversing the same pairs produced 5 / 20 / 7 preferences and 28 → 29 all-five passes. Only 26 of 32 verdicts matched and two changed winners. The larger development gains still need confirmation in use.

### Fresh questions with the other writer

A new set of 40 questions was fixed before either run. It included everyday replies, uncertain sources, physical examples, essays and changes of task. This time `gpt-6.2-sol` wrote at maximum effort and `gpt-6.3-astra` reviewed at medium effort. The two sets of results are for the same answers presented in opposite orders.

| Review | Earlier passed all five | Revised passed all five | Revised preferred / tied / earlier preferred |
| --- | ---: | ---: | ---: |
| First | 36 | 37 | 7 / 31 / 2 |
| Reversed | 37 | 38 | 4 / 34 / 2 |

The reviewer agreed on 33 of 40 verdicts. Seven moved between a preference and a tie. No winner flipped directly to the other writer. Among eight essay and scope controls, both passed seven in the first review. On one short pricing question, the revised response grew to 249 visible tokens where the earlier one used 126. A shorter answer was preferred. The first review also penalized an answer that correctly withdrew an unsupported claim about cost, because it omitted what evidence to check next. That extra requirement went beyond the question.

Mean input fell from 7,289 to 6,519 tokens in the messages and from 11,794 to 11,024 as reported by the provider. Mean visible output rose from 78.6 to 86.5 tokens. Mean latency rose from 15.78 to 16.25 seconds. The one-question improvement and the mixed timing give little basis for predicting a large change on new questions with this writer.

### Missing information and changes of wording

Across the 12 questions affected by a follow-up change to the writing suggestions, all-five passes went from 10 to 11. The reviewer preferred two revised answers and tied ten. In 16 separate questions that pair missing information with a known value or goal, passes went from 13 to 14. Two pairs went each way, with 12 ties. Both answers about a four-minute log assigned zero to an unknown previous count for illustration. Neither showed the original first reading as 4 plus that unknown count. An assumption should show how a missing fact affects the answer.

Those trials motivated moving this principle to the shared instructions. Requiring every short answer to finish a calculation also made little sense for questions about words or feelings. The narrower tests above describe the policy at the time of each run.

A 48-question comparison borrows [CheckList's behavioral tests](https://aclanthology.org/2020.acl-main.442/) and draws on [POSIX's investigation of sensitivity to wording](https://aclanthology.org/2024.findings-emnlp.852/). It keeps the facts constant across three phrasings, including casual and indirect requests. A fourth reuses the casual question verbatim after changing one decisive fact. In one group the very same remark about somebody taking a chair can mean a lost connection to a grandparent or relief for the person who made it. A pass requires an appropriate response to the actual conversation. The score for all four requires every response to pass all five dimensions. The rubric, family name and expected change are withheld from the writer.

This compared two intermediate versions with `gpt-6.2-sol` at maximum effort as writer. The earlier one already had the changes to recall, evidence and most of the writing instructions. The later one moved the missing-information check to the shared instructions and dropped a general demand to finish a calculation. The writer received no private chat or screen data.

| Review by `gpt-6.3-astra` at medium effort | Earlier passed all five | Later passed all five | Later preferred / tied / earlier preferred |
| --- | ---: | ---: | ---: |
| First | 46/48 | 47/48 | 3 / 41 / 4 |
| Reversed | 47/48 | 47/48 | 4 / 37 / 7 |

Both versions passed all four variants in 11 of the 12 groups on the first review. Forty-four preference decisions agreed after switching order, with no outright reversals. In one group the later reply treated dye absorption as certain despite missing information about the material. In another, both writers traced the program correctly but included an unrequested code change. Read the actual answers even when both pass. These scores give little evidence for a quality difference. Mean visible output fell from 89 to 75 tokens and elapsed time from 16.62 to 14.53 seconds. Mean gateway input fell by 13 tokens, with about four more uncached.

The case-specific checklists follow the approach in [WildBench](https://proceedings.iclr.cc/paper_files/paper/2025/hash/771155abaae744e08576f1f3b4b7ac0d-Abstract-Conference.html). The follow-ups test whether Bread still uses the right constraints after a change of focus, a challenge also studied in [MultiChallenge](https://aclanthology.org/2025.findings-acl.958/). These are our own invented tasks and scores.

### Conversations where the answer changes the next question

Nine scripted conversations contained 35 turns in each arm. Each new request included the writer's actual previous answers. Seven threads ran with `gpt-6.2-sol` at maximum effort. Two more with a pending task and a change of scope ran with `gpt-6.3-astra` at medium effort. These were inspected directly. They are separate from the paired table.

- A writer compared two pieces of fabric weighing 60 g each, one covering 2 m² and one covering 1 m². An unweighted average gives 45 g/m². Multiplying back would predict 135 g of fabric even though the pieces together weigh 120 g. The check explains why dividing the combined mass by the combined area gives 40 g/m².
- In the counter exchange, the answer separated the belt's net loss of one counter per tick, the hatch's gain of one, and the change in colour mix. Removing the belt allowed a prediction for the first tick. Predicting an eventual steady state would require more information.
- In the two-tank lesson, the writer had to follow a long essay with a short question about a different slide. The drain of the first tank becomes the inlet of the second, so it changes sign in the balance. A later turn asks which components of a vector actually enter the rule. A final request returns to the essay. All three require the same example and different scopes.
- A hint had to leave a calculation unfinished, a shift-swap text had to sound like a text, and a draft revision had to preserve the opening word for word. The requests tested how easily a teaching instruction could spill over into ordinary conversation.

These transcripts still contained awkward lines. In one explanation the writer added a denial about a third switch the reader had never proposed. In a separate drafting task it was unclear whether a date belonged to the example or the underlying record. Those problems need direct reading even when the arithmetic is correct.

### Expanded cost and time

| Per question across the 200 pairs | Earlier | Revised |
|---|---:|---:|
| Mean message text, o200k tokens | 7,267.5 | 6,519.1 |
| Mean gateway input including cached tokens | 11,772.5 | 11,024.1 |
| Mean cached input | 5,692.6 | 9,451.2 |
| Mean visible answer tokens | 291.0 | 194.8 |
| Median visible answer tokens | 155 | 162 |
| 90th percentile visible answer tokens | 585 | 391 |
| Mean completion time | 8.42 s | 6.81 s |
| Median completion time | 5.82 s | 6.22 s |
| 90th percentile completion time | 14.49 s | 10.70 s |

The largest reduction came from long answers. The 15 essay-related prompts averaged 1,163 → 407 visible tokens, including controls such as an instruction to abandon the essay. Cache reuse, network conditions, queueing and model variation all affect the timing. A token count is insufficient to predict a bill.

### Cost and time in the first comparison

| Per paired test question | Earlier | Revised |
|---|---:|---:|
| Mean message text, o200k tokens | 7,247 | 6,499 |
| Mean gateway input including cached tokens | 11,752 | 11,005 |
| Mean visible answer tokens | 298 | 202 |
| Median visible answer tokens | 154 | 165 |
| Mean completion time | 8.50 s | 6.83 s |
| Median completion time | 5.60 s | 5.98 s |
| 90th percentile completion time | 14.49 s | 11.81 s |

The main benefit was fewer long outliers. The median answer grew slightly and the median request took longer. Cache hits were higher in the revised run. These figures measure complete model responses in the fixture. They cannot isolate speed due to prompt changes, predict time to first word or measure live tool latency.

The separate offline request-size check includes real tool schemas. Plain chat with its 42 visible tools took 13,803 tokens, down from 14,054. That fixture omits optional agent and connection menus. In controlled menu tests the Terminal agent list fell from 5,177 to 2,829 tokens, 28 connected actions from 1,743 to 793, and a two-bot roster with the closed design editor from 597 to 251. Full descriptions stay available on demand. These separate measurements should not be added together as a per-request saving.

The document reader keeps the visible PDF and uses a verified Markdown conversion for the model. A selected page needs an exact match. An ambiguous conversion, unreadable page or visual question can still need original content. A broad request can start with a compact navigable index. Reading the actual sections is necessary for coverage.

In a local audit of 11 converted lecture files, full notes contained 238,753 text tokens and their extracted Markdown contained 71,788. Three invented source tasks used 1,349 tool-result tokens across six reads with the Markdown path, versus 10,392 across eight reads in the comparison. The index alone is insufficient evidence. Cache differences meant the smaller arm still used more uncached input in that small tool test.

### How much context reaches the model

A local replay checked 378 parseable tool results from 19 study conversations. The renderer still gets the original data. The model gets the full source context, including claims and relationships. In 152 hits a second copy of an excerpt could point to that same passage in the context. The check verified the text within the corresponding numbered result alongside the titles, headings, paths, links, offsets and source context. A partial overlap retains both copies. No answers were generated in this measurement.

| Tool | Results | Mean input tokens before | After |
| --- | ---: | ---: | ---: |
| Garden search | 71 | 6,551 | 3,866 |
| Page | 169 | 1,571 | 1,520 |
| Source excerpt | 129 | 1,704 | 1,650 |
| Text search | 9 | 5,022 | 5,022 |

A separate check reconstructed earlier messages available within a runtime session at dispatch. Of 230 recent-history frames, just nine had a removable in-order match. For those nine, mean input fell from 4,165 to 739 tokens. Across the 230 frames it fell from 5,418 to 5,128. A fresh runtime session often has no earlier messages. In that case the stored discussion supplies essential context. Never count that history as a duplicate just because it exists in the chat database.

These are one-time counts per captured block. The number of model calls that reuse a block, cache accounting, and changing tool results all affect actual cost.

### Earlier replies under different highlights

Of 2,284 inline questions in the history replay, 662 across 58 conversations would receive shorter excerpts of older side replies with readback enabled. On those 662 turns the difference in message bodies averaged 1,320 tokens, with a median of 921. Across all inline questions the mean was 383 and the median was zero. This assumes an eligible, personal turn with the usual memory tool. It excludes later readback calls, context limits, tool schemas, provider framing and caching.

The projection preserves each user question, the main discussion, the selected branch, the latest reply and answers attached to the same selection. Requests for an earlier explanation or a full draft keep the original history. No stored message changes. All 524 distinct excerpts reopened exactly from the local database. A reference is available only through the current run. Reopening checks the owning user, conversation, chronology, eligibility and published text version. If that reply changes or disappears, it cannot be returned using the old reference.

### Finding a passage in the course index

A read-only test asked the 51 built-in retrieval questions using the same index, keyword search and local vector model in both arms. The comparison uses the unmodified query with ordinary ranking as its control. Both use today's index reader and word matching. The revised path also uses question focus and ranks evidence within a passage. It keeps an explicit abbreviation relevant without rewarding every copy, preserves a matching original page when several notes quote it, and reserves room for a passage matching a description of an unfamiliar term.

| Measure | Control | Revised |
| --- | ---: | ---: |
| Expected title somewhere in results | 42/51 | 47/51 |
| Expected title first | 26/51 | 29/51 |
| Mean reciprocal rank | 0.608 | 0.695 |
| Cross-Garden titles found | 4/4 | 4/4 |
| Mean text tokens | 2,960 | 2,746 |
| Median elapsed ms | 2,839 | 2,701 |

The remaining four misses include different textbook or lesson titles with relevant passages, and a superficial mention can count as a hit. For example, an explanation of repetition coding and fading came from the original textbook. A title check missed it. These scores describe search, with no claim about correctness of a finished answer. Local timing depends on cache state and other work.

## Repeat the checks

Use a development checkout with dashboard dependencies and the ChatMock environment installed. Run from `dashboard`. The replay uses the real prompt builders and a synthetic agent inventory. It sends no requests until a loopback ChatMock URL is supplied. No archived message or source file is a model input.

```sh
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/tutor-replay.mjs --suite all
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/dialogue.mjs --teaching
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/source-dialogue.mjs
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/audit-pdf-context.mjs
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/request-size/measure-request-size.mjs --check
```

The writing suites are `core` (169), `reading` (31), `teaching` (the first 200), `application` (40), `assumptions` (16), `behavior` (48), `delivery` (32), `shifts` (32), `range` (48), `challenge` (32), `notation` (24), `applied` (28), `generalization` (40), `catalog` (16) and `all` (556). A list of individual case names can replace the suite flag. The dialogue script accepts named threads. The source dialogue compares the reader using `--raw` with the reader using the default Markdown view. Its only tools read the invented course.

### Paid or metered model comparisons

Use a new local output path for each run. Run the writer twice over the same cases with the same model and effort. Save the first policy as `before.json` before changing the implementation and the second as `after.json`. To test one aspect of today's policy, give the first run `--variant without-continuity` or `--variant without-activity` and leave the second on the full policy. Those switches do not reconstruct an older build. The historical table used the earlier policy preserved at the start of the comparison. The input hashes identify the requests, and generation can vary.

```sh
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/tutor-replay.mjs --suite teaching --url http://127.0.0.1:PORT/v1 --model WRITER --effort medium --workers 1 --out before.json
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/tutor-review.mjs --before before.json --after after.json --url http://127.0.0.1:PORT/v1 --model REVIEWER --effort medium --workers 1 --out review.json
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/tutor-review.mjs --before before.json --after after.json --url http://127.0.0.1:PORT/v1 --model REVIEWER --effort medium --workers 1 --flip --out reverse.json
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/summarize-tutors.mjs --before before.json --after after.json --review review.json --reverse reverse.json
```

Using a separate reviewer, hiding the labels and reversing presentation order help expose bias. Look at the actual answers for the failures and any new winners. A one-word answer can be ideal. A well-written explanation can still be wrong.

### Optional read-only measurements on a local profile

These need an existing local database and the owner's course folders. They emit aggregate counts and case numbers. They do not produce transcripts or send personal material for review. The date range and active chats affect the results.

```sh
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/replay-study-history.mjs --db DATABASE --user OWNER_ID --until "2026-12-19 09:16:00" --inline-readback
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/audit-study-context.mjs --db DATABASE --threads ID1,ID2 --since "2026-12-13 05:20:00" --until "2026-12-19 08:09:07"
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/audit-source-reads.mjs --root CONTENT_ROOT --garden SLUG
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/compare-gardens.mjs --db DATABASE --root CONTENT_ROOT --user OWNER_ID
```

For the combined keyword and embedding test, add `--url http://127.0.0.1:PORT/v1` to the last command. Only built-in questions are embedded. The saved index must already contain vectors for the same local model.
