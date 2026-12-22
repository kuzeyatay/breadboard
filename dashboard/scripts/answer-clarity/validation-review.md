# Breadboard answer quality and runtime checks

21 December 2026. All tests ran against source or isolated builds on Windows. The desktop app stayed open on its existing build. A reboot by itself does not establish which edits were packaged. The timings below measure individual operations and controlled requests.

## What changed for a reader?

The main comparison improved from 135 to 166 complete answers out of 200. Mean provider input fell 12% and visible output fell 33%. The median wait rose from 5.82 to 6.55 seconds. On the first 40 fresh questions there was no clear gain. The [paired results](#paired-answer-review) also show how changing the writer or grading order changed the outcome.

The [search comparisons](runtime-review.md#which-search-work-moved-to-rust) cover 3,840 ordered result positions on synthetic indexes and 1,630 on an isolated copy of real keys and vectors. All matched. On 138,000 synthetic rows the median fell from 5.13 seconds for a full scan to 2.00 seconds for the Rust-assisted first query and 0.15 seconds for a new query reusing that index. The [graph results](#timing-the-same-tools) cover a separate optimization that stays in JavaScript.

## What makes a reply useful?

The student in a long exchange may have understood each sentence but still be missing a link. A reader who hears that three positive charges leave while two enter has to do two things to understand the consequence. They have to subtract, then recognize a net movement of charge as an electric current. A useful answer does both. It can say “Each cycle moves one extra positive charge out. Repeated cycles therefore produce a small outward current.” For a removal question, trace the direct effect that disappears immediately and the slower effects of losing whatever the part maintained.

For another example, take a bag that starts with eight tokens. You add four and remove four. “It stays at eight” answers the count question. “Four came in and four went out, so the count changed by zero even though the contents may have changed” also answers how it stayed steady. Saying an object is different from something else rarely supplies the missing step.

These are editorial examples. No subject answers are installed. One short cue can steer the current turn. Evidence selection and past questions supply the particular topic and notation. A direct edit, personal news or a quick decision can skip the teaching structure entirely. The main risks I saw were these.

| What went wrong | Check for the answer |
|---|---|
| A plausible definition left the next inference to the reader | Give a plain meaning and work the deciding step with the actual values or observable consequence. |
| Two reasonable counts looked contradictory | Name the property being counted. When categories intersect, distinguish possible combinations and observed ones. |
| A remembered example quietly changed the assumptions | Keep the current source in charge. Map earlier symbols, units and conventions explicitly. Describe examples as hypothetical where needed. |
| An essay retold the last answer and missed the reason for the earlier questions | Start from the problem. Resolve the relevant questions as the argument develops, including the step that led to each result. Keep a requested revision on its own draft. |
| An eager answer gave away the exercise or offered unsolicited coaching | Leave the next calculation to someone asking for a hint. Respond to what a person shared before deciding whether advice fits. |
| A correction or a short follow-up fetched a different subject | Use the corrected subject, anchor a highlight to its parent, and reopen the original whenever an excerpt is insufficient. |

The distinction between understanding a mechanism and reciting facts matters for the tests. In [Schwartz and Bransford’s experiments](https://aaalab.stanford.edu/papers/time_for_telling.pdf), students who first analyzed contrasting cases could make better predictions after instruction. That motivates changing one condition across related questions. A [study of children explaining a mechanical toy](https://pubmed.ncbi.nlm.nih.gov/24945685/) found different effects on causal understanding and recall of incidental details. Its age group and learning task limit the analogy. Neither result implies that every chat should be a story, a quiz or a pair of opposing claims.

The [teaching review](teaching-review.md#evidence-behind-the-choices) covers tutoring, reading level, examples, repetition and the limits of brain imaging. The [writing checks](README.md) include [Humanizer](https://github.com/blader/humanizer) as an editing reference. I used these as design guidance. The benchmark assesses model responses. It measures neither student retention nor neural change.

## Local history and follow-ups

A read-only replay through 21 December at 07:55 UTC covered 7,202 user requests across 1,101 conversations. It matched 5,955 completed answer pairs. Counts describe the available stored rows and filters. A missing, private or incomplete row is not a scored failure. Private conversations, notes and screen text stayed out of the model benchmarks.

Of 56 long-form requests, 33 followed at least one completed exchange and 29 followed at least two distinct completed exchanges. In the recent lead-ups, 20 included work on a highlight, 16 included a check or definition, 14 earlier writing, 13 an explicit difficulty and 10 a question about motivation. These categories overlap. This is why the cue for an essay can carry earlier questions without pasting the whole lesson into each request.

The extra writing cue averaged 25.1 input tokens. Thread continuity added 7.0. Together the mean was 32.1, the median zero, the 95th percentile 133 and the maximum 304. Typical local computation was 0.14 ms. This counts only the cues. The full request also contains tool schemas, history and evidence.

Of 2,310 inline questions, 1,141 had shorter history with exact readback available. Among those changed requests the median reduction was 2,770 tokens. The median over all inline questions was zero. All 923 distinct shortened replies reopened exactly. There were 282 requests with a complete reply duplicated in the highlight.

## Paired answer review

For the main comparison, the writer received synthetic prompts, never the grading key. The reviewer saw both anonymized answers, the allowed context, the question and its criteria. Passing requires all five dimensions on the same reply. Both models used medium effort, with gpt-6.3-astra writing and gpt-6.2-sol reviewing. The 200 cases include development examples, so this is a regression comparison. Tool execution was disabled and the full tool catalog was excluded. The [runtime review](runtime-review.md) separately checks actual transport and the effect of 42 visible schemas.


| Scored on 200 questions | Earlier | Revised |
|---|---:|---:|
| All five requirements | 135 | 166 |
| Answered all parts | 158 | 176 |
| Correct | 192 | 194 |
| Used the right evidence | 185 | 194 |
| Made the reasoning clear | 190 | 196 |
| Suitable form and tone | 172 | 195 |
| Mean input from message text | 7267.5 | 5815.1 |
| Mean provider input including overhead | 11772.5 | 10320.1 |
| Mean visible answer tokens | 291 | 196.2 |
| Median visible answer tokens | 155 | 134 |
| Mean time per model call | 8.42 s | 8.16 s |
| Median time per model call | 5.82 s | 6.55 s |
| 90th percentile time | 14.49 s | 14.07 s |

Of 200 pairs, 42 changed from failing to passing, 11 changed from passing to failing and 23 failed in both versions. The reviewer preferred the revised answer 71 times and the earlier one 32 times, with 97 ties. The essays improved from 6 to 12 out of 15, lead-up questions from 6 to 9 out of 12, memory from 5 to 9 out of 12 and reading from 17 to 20 out of 31. The groups overlap.

The final integration used new outputs for 51 changed messages compared with the first 200-question run of this revision. It reused the remaining answers after checking their complete message hashes. It verified the pair review keys against the question, context, criteria and exact answers. The earlier side of a pair can receive a different grade in a new comparison. Before the final refinements one review scored 136 and 167 on the same set. A one- or two-answer shift is within the grading variability observed here.

The revised requests used 20% fewer message tokens, 12% fewer total prompt tokens and 33% fewer visible output tokens on average. Provider-reported uncached input averaged 6079.9 and 4581.8. Cached input depends on request order. Timing includes unusually slow responses, queueing and changing machine load. The median rose even though the mean fell. These calls cannot establish an overall speedup or a billing reduction in a running conversation.

### New questions and repeated grading

I set aside 40 questions in ten unfamiliar situations for a comparison against the earlier writer configuration. These include practical decisions, a personal exchange, short writing, a mechanism, a changed assumption, a units error and a link between courses. The first review scored **34 earlier and 33 revised**. Preferences were 5 earlier, 28 tied and 7 revised. Mean message tokens fell from 7,228 to 5,744. Both sets of visible answers averaged about 120 tokens. The first trial gives no clear evidence of a general quality gain.

Two scoring problems and two product errors surfaced in that review.

- A door opening for everyone with a stripe leaves it unclear whether any other card can work. I made the exclusivity condition explicit in the source used by four questions. A separate unit-conversion rubric now accepts either consistent unit throughout.
- A request for only a short instruction could still acquire a footnote. Literal outputs can leave attribution in the separate source records. Requests for explicit citations keep priority.
- Asking to connect two named ideas could retrieve material about the first idea twice, leaving the model to invent notation for the second. An explicitly named, authorized course now receives its own search ranking. A worked example across two courses used the supplied letters and showed why row four was three rises above row one. Ordinary follow-ups, closed scopes and isolated Gardens have separate tests.

In the follow-up, nine of 80 writer inputs changed. I reran those nine and reviewed all 40 pairs. The scores were **37 earlier and 38 revised**, with 4 earlier preferences, 26 ties and 10 revised preferences. Among the 34 pairs with unchanged answers and rubrics, the reviewer changed three individual pass decisions. The new ratings therefore mix software changes, corrections to the cases and judging variability. These questions are now development material.

### Changes that did and did not help

In a comparison of 14 classification prompts, always counting combinations made answers longer and invited unwarranted assumptions. Complete passes fell from 13 to 8. The earlier wording remained. For 19 questions about a changed condition, explaining what keeps working and tracing plausible alternatives helped in one trial, with 12 versus 17 complete passes. Mean visible length grew from 158 to 184 tokens. The final prompt condenses the guidance to stay within the existing 70-token cue budget. A fresh run on the affected questions is included in the 200 above.

A separate 18-pair notation check went from 15 to 17 complete passes. A change that helped explicit sign and symbol questions fared worse when applied too broadly. A 28-question application check went from 23 to 19 complete passes. This is a reason to check wording changes on several kinds of question and give a direct answer, a hint and a longer explanation different amounts of room.

### Matching and filtering a set

Seven more completed turns appeared between the 05:30 audit and the final one. In one three-turn sequence, the reader asked for a mapping, changed what the same items should be grouped by, then asked which documents satisfied a narrow condition. The second answer ran to 4,350 tokens with eight numbered sections. The third expanded the condition to a broader category and included an unsolicited study plan. The requests also carried evidence from other courses with generic titles. A match for a word like “map” gives little evidence that another field is relevant.

For a bounded collection, keep its identifiers and scope, and give the reason with the match. A match can be missing or multiple. A request for a strict subset needs a distinction between an exact match, an item that partly qualifies and an item we could not inspect. A user who asks across courses can still get a comparison.

I constructed 16 examples about workshop tasks, music lessons, file manifests and meeting votes. They include an unreadable file, a participant who left, partial coverage and unrelated pages with matching numbers. Thirteen of 16 requests changed. Mean message tokens fell from 5,803 to 5,775, and visible tokens from 206 to 173. The first review scored 10 and 11. It sometimes called legitimate links unsupported because it received the source text without the URLs.

The reviewer now sees the same fixture locations the writer can cite. With that fix, it scored 8 and 13 complete answers. Reversing the same pairs gave 9 and 11. A correct meeting summary could still leave a voter's status implicit. A relevant topic in another course could still be described as a verified assignment. In one presentation, factual scores fell from 15 to 13 even though more answers passed all five checks. The grading variation matters, especially on this small set.

### Following the same collection through three turns

In a separate synthetic dialogue the reader asked for page matches for 20 questions, regrouped them by function and asked which teaching units were software-only. Each question received the earlier generated answers. The first turn gave the correct document and page for 19 items and left the unmatched item unresolved, even though a different course had a tempting match. The second answer grouped all 20 but repeated the mapping in a summary. Both are observations from one run.

The third turn changed the name used for the collection. Unrelated material appeared in the request again. The reader now uses the preceding collection to interpret a nearby subset question while preserving an explicit comparison or a request for advice. I repeated the last turn with the same earlier messages. The unrelated source stayed out. Both answers identified the three software-only units and the mixed one. Visible tokens went from 703 to 619. The later answer still described some nonmatching units in more detail than necessary.

### A second writer

Swapping the writer and reviewer in a targeted 12-question trial gave mixed results. The writer received the same 42 tool definitions with tool execution disabled. I varied only the current writing cue, which changed 11 of the 12 requests. With gpt-6.2-sol writing and gpt-6.3-astra reviewing, 9 answers passed without the cue and 7 with it. Preferences were 3 without, 6 ties and 3 with. The cue helped with a symbol, an essay and a hint. It lost on file ordering, a missing position in a vote and a question about an automatic input. Both sides omitted a possible alternate scenario in a queue example that the rubric expected even though the user did not explicitly ask for it. Some criteria reward anticipating a reader's next question. Real readers may prefer to stop earlier.

The selected IDs were `bindPurpose filterStrict fileMatrix hearingMap readAnalogy readUntouched readNothing readSymbol trackEssay trackSignHint roomHeadline dayLoss`. The earlier messages, prompts and marking keys are synthetic. Neither variant includes private student work.

## Finding the right evidence

Ranking improvements and speed comparisons have different acceptance criteria. A corrected search should find a better source. An optimized implementation of the same search should return the same output in the same order.

A long rephrasing in the local history described a process to identify the missing name. Earlier search could reduce it to one ambiguous noun, then retrieve an appealing but irrelevant analogy. During the same exchange an encoded link with a missing directory failed to resolve, and the next read lost the course identifier. These are three separate problems.

- A correction can retire a bad subject. A description keeps the relationships between its parts. A well-supported local result no longer adds cross-course titles automatically. A request to compare courses still can. Existing permissions control which courses are available.
- Misspelling recovery uses the words already in retrieved passages. It can help a long unmatched word with a single unambiguous near match. Ambiguous changes stay unresolved. This adds neither an external request nor a second search. [Passage retrieval with typos](https://aclanthology.org/2021.emnlp-main.225/) and [dense retrieval robustness](https://arxiv.org/abs/2204.00716) motivated checking the clean queries separately.
- A page read prefers an exact path. An incomplete path must have a unique suffix inside the authorized Garden. The returned continuation carries the canonical Garden, page and offset, plus the active view and page range where needed. In a read-only replay the first 4,000 characters matched the previously successful read and the continuation retrieved the last 305. Editing still requires an exact target.
- For a source with a verified Markdown conversion Bread reads the text while preserving the original attachment in the interface. Images, handwriting, layout, missing sections, PDF edits and explicit original-page requests retain the PDF path. See the [source checks](runtime-review.md#source-choice).

| Search comparison | Expected title found | First place | Mean evidence tokens |
|---|---:|---:|---:|
| Original 51 questions | 42 → 47 | 26 → 29 | 2,965 → 2,327 |
| Second set of 40, before and after the descriptive query change | 36 → 37 | 17 → 17 | 2,348 → 2,357 |
| First set with one typo, 45 eligible | 36 → 39 | 22 → 25 | 2,288 → 2,245 |
| Second set with one typo, 39 eligible | 28 → 31 | 15 → 17 | 2,287 → 2,259 |
| Explicit corrections, 57 eligible | 36 → 46 | 34 → 35 | 865 → 997 |

The first two sets used the local embedding model and keywords. The original four cross-course targets remained present. Seven of the second eight were found in both conditions. Seventeen typo ranks rose and none fell. All 91 clean title ranks stayed the same when enabling the spelling change alone. Five corrections lost rank, and the correction strategy returned more text on average. A hit means that the expected title appeared in the evidence. It does not prove that the selected paragraph or final answer was right.

A separate measurement across 441 stored Garden tool results used one result per call ID and verified the projection twice. Input fell from 976,564 to 820,961 tokens across those payloads. Of 17 figure results, 13 had redundant captions. All 88 removed copies could be reconstructed exactly from the retained Markdown. Image paths and inspection evidence stayed available.

For screen hits, 186 of 189 long text segments had two usable search terms on a line. The benchmark chose those terms from the hit itself. Earlier excerpts kept both terms in 185 cases and the new excerpts in 186. Unrelated distant endings appeared in 169 versus 2 excerpts. The smaller selection used 11,201 tokens in total versus 75,266. The tradeoff was real. It retained the entire matched line in 182 versus 184 cases and the following line in 163 versus 184. This tests selection after a hit. It does not establish how often screen activity was useful or whether a viewed item was actually chosen.

## What was still being sent?

The eight request-size scenarios shared one cacheable prefix. Plain chat measured 13,162 input tokens, including 8,262 for the 42 tool definitions. See [the fixture and exclusions](../request-size/README.md). An earlier run on 12 December measured 24,550. That long-range comparison includes earlier work and different registry versions.

The 42 definitions account for much of the remaining fixed input. A paired trial on 25 questions with a small local model compared sending these definitions with sending just a disabled placeholder. Tool execution was disabled in both. The placeholder saved 10,304 provider tokens on the first cold question. Those extra tokens were cached on every warm question. Median warm time rose from 26.2 to 38.9 seconds when removing the catalog, even as the mean fell from 38.7 to 33.1. Complete passes were 2 versus 4. A separate extra writing reminder improved complete passes from 5 to 7 but reduced coverage from 16 to 11. Neither trial justifies dropping tools or piling more instructions onto every question. [ToolRet](https://aclanthology.org/2025.findings-acl.1258/) and [LongFuncEval](https://arxiv.org/abs/2505.10570) motivate measuring how often tools remain available and usable.

A recent two-word device request consumed 132,085 reported input tokens over two calls. The old conversation still included a video analysis and web research. On a standalone control or an explicit current-prompt-only request, the dashboard can now signal that the model needs no older research. The runtime keeps the user requests, published answers, tool calls, active results, permissions, action receipts and actual history. Only long text outputs from matched earlier research calls before a completed answer qualify. An attachment, branch, pending task, retry, missing server frame, unresolved call, ordinary follow-up or active research request retains the normal path.

In a local reconstruction of the device request, seven old results went from 15,941 tokens to 71. The request difference including the signal was 15,855 tokens in the serialized comparison. The following question got the original readings back. A separate real Hermes loop with a fake provider verified that the omitted data survived in history. This does not predict the eventual charge or the provider's cache behavior. A different history prefix can change how many tokens are cached. [Experiments with irrelevant context](https://aclanthology.org/2025.emnlp-main.674/) also give a reason to check whether the extra material distracts from the actual task.

## Timing the same tools

The [native implementation and equivalence checks](runtime-review.md#which-search-work-moved-to-rust) cover the Rust vector reader, the original exact scorer, partial streams, changed snapshots, filters, ties and fallback. The host chooses the executable. Ordinary chat requires no external Rust installation. A repeat release run over 96,000 indexed rows matched all 1,440 returned positions. Median time was 1,419 ms for a full scan, 979 ms for building the Rust index plus scoring, and 88 ms to reuse it. Reusing the JavaScript-built index took 78 ms. The benefit comes mainly from building the index faster and avoiding the repeated full scan. This path requires the rebuilt host and a database with revision tracking.

The course graph is already in memory. Keeping that data in place let the graph reader skip building prose for unseen edges, reuse the node index and order only the edges reached. A bounded cost queue preserves the old tie order even if a node gets a cheaper route later. Co-citation evidence stays private to each request.

| Largest map, 4,715 nodes and 33,828 links | Queries | Earlier median | Revised median |
|---|---:|---:|---:|
| Nearby pages | 24 | 132.85 ms | 39.03 ms |
| Nearby pages with chat evidence | 16 | 149.31 ms | 60.67 ms |
| Filtered walks | 32 | 127.37 ms | 43.34 ms |
| Paths between pages | 16 | 120.59 ms | 51.71 ms |
| Resolving pages and missing references | 8 | 124.16 ms | 55.89 ms |

All 1,440 serialized outputs across 15 course maps matched exactly. Another 16,384 seeded queries on 512 synthetic maps matched, including cycles, tied paths, repeated IDs, missing targets and ambiguous aliases. Timing excludes disk reads and model time. On tiny maps some differences were below the measurement resolution.

## Recovering an answer

A failed metadata lookup after the model had answered could put the same question back in the work queue. The recovery test now recognizes read-only pipelines and checks both sides of a conditional, including text beyond the shorter diagnostic summary. An incomplete change or failed operation still qualifies for recovery. This test never grants permission to run a command.

The interrupted long reply was a separate failure. Stopping the run could replace the public text with a status word. The stop path now retains published content, and a continuation uses the interrupted reply and its boundary. Private reasoning stays out of the reply. The Ask Here path also accounts for the two Windows representations of the same authorized path.

Two interrupted benchmark connections coincided with service failures in local logs. One gateway process had the Windows [stack overflow exit code](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/debugging-a-stack-overflow), and a supervisor was lost separately. The tests resumed from completed request hashes. These observations do not establish the cause of the service failures. The changes above address chat behavior. Service stability remains an open question.

## Repeating the checks

This comparison uses synthetic examples and read-only audits separately. The [writing benchmark](teaching-review.md#repeat-the-checks) explains the model flags. Supplying a loopback model URL to the writing or review scripts can use metered inference. The scripts below construct the writing requests without contacting a model. From the dashboard directory with its dependencies installed, run the following in PowerShell.

```powershell
$runner = @('--import', './scripts/learn-worker-import-hook.mjs', '--experimental-strip-types')
node @runner scripts/answer-clarity/tutor-replay.mjs --suite all
node @runner scripts/answer-clarity/tutor-replay.mjs --suite catalog --variant delivered --workers 1 --without-cue-out ./control.json
node @runner --test tests/reply-kind.test.mjs tests/tutor-replay.test.mjs tests/study-context.test.mjs tests/terminal-garden-grounding.test.mjs tests/cross-garden-retrieval.test.mjs
node @runner scripts/request-size/measure-request-size.mjs --check
```

All 556 cases passed construction and separation checks for the writing and grading prompts. A dry run counts requests. The scored comparisons used the subsets identified above. To compare two saved sets of answers, use `tutor-review.mjs`, repeat with `--flip` to a separate file, then pass the two reviews to `summarize-tutors.mjs` as `--review` and `--reverse`. The current scorer supplies the page locations. Older reviews can still be checked against the exact earlier prompt using their original keys. Recreating the earlier writer requires its historical code and fixture. A comparison with `--without-cue-out` isolates the extra guidance in the current version.

The following commands require the indicated local inputs. DATABASE and HERMES_STATE_DB represent the corresponding SQLite files. OWNER_ID is the numeric owner ID. TRUSTED_OLD_READER.mts is the earlier graph implementation you trust, kept separate from the current one. Add `--url` with the local embedding service's loopback v1 URL to use embeddings in the Garden comparison. Its queries are fixed by the test. Without that URL the comparison uses lexical search.

```powershell
node @runner scripts/answer-clarity/replay-study-history.mjs --db DATABASE --user OWNER_ID --until "2026-12-21 07:55:00" --inline-readback
node @runner scripts/answer-clarity/audit-garden-payloads.mjs --db DATABASE --state HERMES_STATE_DB --user OWNER_ID --since 2026-12-17T00:00:00Z --until 2026-12-21T05:30:00Z
node @runner scripts/answer-clarity/audit-screen-passages.mjs --db DATABASE --user OWNER_ID --until 2026-12-21T05:30:00Z
node @runner scripts/answer-clarity/compare-gardens.mjs --db DATABASE --root CONTENT_ROOT --user OWNER_ID --current
node @runner scripts/answer-clarity/compare-topology.mjs --before TRUSTED_OLD_READER.mts --synthetic --count 16384
node @runner scripts/answer-clarity/compare-topology.mjs --before TRUSTED_OLD_READER.mts --garden PUBLISHED_GARDEN_DIRECTORY --count 96
```

Use `--transfer` for the second Garden set, `--typos` for the spelling perturbation and a separate `--corrections` run for corrections. See the [runtime measurement commands](runtime-review.md#repeat-these-checks) for the release executable and vector comparison.

The verification run passed 1,262 dashboard checks across 119 selected test files, 109 Hermes checks and 527 Rust checks. After the last follow-up scope change, all 183 affected dashboard checks passed again. The final message hashes matched all 200 main cases, 40 follow-up cases, 16 collection cases and both sides of the 12-question second-writer trial. Four Rust cases were ignored, including tests requiring external state or binaries and timing experiments. The targeted TypeScript check found no diagnostics in 82 source files. Lint still reports issues in the larger working tree, including React hook checks in the Garden workspace. These are scoped results. They do not certify every package, the running desktop installation, or its gateway.
