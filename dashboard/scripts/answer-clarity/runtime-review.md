# What reaches Bread on a real turn

See the [follow-up measurements](validation-review.md) for the latest answer comparisons, history, search and graph results.

20 December 2026. These are development measurements on Windows. The desktop app stayed open on its installed build. Only isolated workers and test clients ran the new code. A faster database query removes one part of a wait. Tool choice, model generation, cache hits, context size and network time can still dominate a reply.

## Finding an explanation that went missing

One saved request had the right question, but a model switch added a user-role marker just ahead of it. Hermes combined the two adjacent user messages. It still pointed at the old position when attaching the turn's instructions and evidence. This could drop the selected source, continuity, writing guidance and current access context together. Logs showed this repair pattern before 27 of 46 sampled first provider calls. They cannot establish exactly what the provider saw in each call.

An offline transport test captured the actual request body, including a second model call after a tool round. The three new cases failed before the cursor fix and passed afterwards. The cursor now follows the surviving message by identity even when the same question occurs twice. Transient evidence appears once on the current turn and stays out of stored messages.

A separate model experiment used 32 invented turns with 42 registered tool schemas and tool execution disabled. Removing the per-turn context deliberately left just 6 replies meeting all five criteria. With the context in place 27 did. The reviewer preferred the intact answer in 26 pairs, tied 5 and preferred the stripped answer once. This measures sensitivity to lost context. Treating every historical request as broken would overstate the improvement.

## How much history is enough?

The active highlight gets its immediate surroundings. An earlier reply can be shortened if Bread can open the exact text again. A request to review a whole proof, extend a lesson or revise a draft needs the work itself. Selection positions and nearby words distinguish repeated passages. The thread reader checks conversation, owner, branch, message and revision on each read and includes a continuation offset.

- In a fixed local replay through 19 December at 09:16, 2,284 of 7,124 user requests included inline selections. With thread reading available, 1,110 frames changed. All 906 distinct shortened answers reopened exactly. There were 278 requests with a complete reply duplicated in a highlight. The median reduction across all inline requests was zero. Among the changed frames it was 2,721 tokens.
- A separate 18-request sample after a restart went from 250,678 to 138,644 tokens across the reconstructed recent history and user message. All 36 references read back correctly. Both replays count text before downstream deduplication and any later reads.
- With all context present, full versus shortened history scored 28/32 each in one paired review. The four long highlights averaged 23,153 versus 17,516 input tokens. The other 28 requests were identical on input. In the preceding context-loss comparison the reviewer gave the very same intact responses 27/32. A single point can be review noise.
- In eight simulated conversations about resuming a task after context loss, three controls already contained the needed text. Both versions answered those. On the other five, exact thread reading recovered the missing content in all five versus zero. Total model rounds fell from 31 to 17 and tool calls from 26 to 9. Reported input fell from 391,314 to 220,773 tokens. Uncached input rose from 54,239 to 57,298. Lower total volume does not guarantee a lower bill.

## Source choice

Use the linked, verified Markdown conversion for text. Keep the PDF available for figures, handwriting, missing passages, layout, edits and explicit requests. The attachment shown to the reader stays the same. A local long HTML document had 826 parts. A shorter index reduced the attachment description from 28,373 to 339 tokens while keeping the parts readable.

In three synthetic reading dialogues, tool output fell from 10,392 to 1,349 tokens and calls from eight to six. In a separate five-question test, the writer used no image for a text overview or a narrow text question. It requested the relevant page for a visual question, an explicit image request and a gap in the conversion. Two runs produced that pattern. The figure tool in those dialogues returned prepared labels. OCR and actual PDF drawing are separate checks.

In a local renderer comparison, 39 returned images from 27 pairs of requests matched byte for byte, including crops and repeated pages. Median elapsed time per call fell from 195 to 179 ms. The fast path skips an extra PNG encode only on compatible rendered pages. Page-specific figure requests skip an unnecessary catalog read. The page and the linked assets still have to be inside the authorized Garden.

## Which search work moved to Rust?

I used the [Rust Anything](https://github.com/erkamyaman/rust-anything) approach of measuring the original path and comparing complete results. Breadboard already ships a Rust runtime. Its new optional command builds a temporary index of vector directions. No external conversion tool or new service is required.

A rounded vector can make two close matches change places. The index therefore stores how far each rounded vector lies from the original unit vector. That distance bounds the possible error in its score with a unit query. A row is skipped only when even its highest possible score falls below the 60th best lower bound. The original scorer reads all remaining vectors and uses the original tie order, identifiers, Garden scope and passages. Very broad ties trigger the full scan.

The desktop host supplies the reader executable. The dashboard search worker checks the database path, read transaction and scope. The native process opens that file read-only, compares the database generation, semantic revision and schema, and streams a bounded batch. A failed exit, incompatible snapshot or incomplete batch leaves the JavaScript reader available. The next search can reuse this index until an embedding, key, membership or schema changes. Ordinary chat writes leave it valid.

| Synthetic library, 384 dimensions, 19 Gardens | Full scan | JS index, first use | Rust build plus exact scoring | Next query, Rust-built index | Compared positions |
|---|---:|---:|---:|---:|---:|
| 32,000 rows, 3 trials | 1,061 ms | 916 ms | 578 ms | 45 ms | 960 |
| 96,000 rows, 5 trials, extra covering index | 1,013 ms | 1,382 ms | 652 ms | 51 ms | 1,440 |
| 138,000 rows, 5 trials | 5,134 ms | 5,438 ms | 1,998 ms | 151 ms | 1,440 |

All 3,840 compared positions matched, including full passage objects and worker round trips. Each trial rotates the first method. The warm query has a different vector and reversed scope. Timings are local medians with a fresh in-memory index on first use, including the Rust child startup and transfer. They exclude creating the outer dashboard worker. A separate single first worker job at 138,000 rows took 2,553 ms. The OS disk cache was not cleared. Different loads and on-disk layouts make comparisons across rows unreliable.

A read-only replay on the real index with the JavaScript builder matched 720/720 ordered positions on 12 built-in questions, including three single-Garden queries. It used the same read snapshot for the direct and accelerated searches. The open desktop database had no revision triggers yet.

For a second, native check, I copied only eligible row keys, hashes and vectors into an isolated temporary database. It held 139,146 rows across 19 Gardens. The source stayed read-only. Twenty-nine searches used sampled vectors and mixtures, varying the Garden scope and order. The release executable and the exact scorer agreed on all 1,630 returned positions, including order and membership. One scope was empty in both. The temporary database was removed. Its stripped-down layout would make timing comparisons to the live library misleading.

### Two other kinds of search

- **Exact text search.** The limiting work included file access, UTF-8 decoding and waiting once per line. A Rust file pass alone took 34.6 s on first use and 0.5–1.3 s with warm files before matching. The revised Node worker reads small batches of files and scans decoded blocks synchronously with the same JavaScript regex semantics. On 10,587 Markdown files in 19 Gardens, the median fell from 3,007 to 1,031 ms across ten valid queries. All results and both additional validation errors matched the original. A cold disk can still dominate.
- **Which pages were selected?** In 51 fixed questions using both keywords and the local embedding model, the reference title appeared in 47 results versus 42 with the earlier ranking. It came first in 29 versus 26. All four cross-Garden targets were found in both. This intentional ranking change is evaluated separately from the identical-results tests. A correct title alone says little about the quality of an answer.

## Which response changes held up?

The [teaching review](teaching-review.md) explains the five criteria, sources and earlier comparisons. In these experiments the writer was gpt-6.3-astra and the reviewer was gpt-6.2-sol at medium effort unless stated otherwise. The writer received synthetic prompts without any grading keys. The reviewer saw the question, context, anonymized pair and case-specific criteria. A complete pass needs the requested answer, correctness, grounding, an intelligible link and suitable form. Preferences and complete passes measure different things.

| Paired experiment | Complete passes | Preferred earlier / tied / preferred later |
|---|---:|---:|
| Add the relevant writing cue on 71 changed requests | 44 → 58 | 18 / 28 / 25 |
| Ask for an intermediate step even when obvious, 37 changed requests | 31 → 27 | 14 / 15 / 8 |
| Expand already delivered instructions with another general writing reminder, 32 requests | 28 → 29 | 3 / 26 / 3 |
| Add another general reminder to give a concrete step, same 32 | 28 → 28 | 3 / 28 / 1 |
| First shorter guidance trial, 64 delivered requests | 51 → 52 | 12 / 44 / 8 |
| Subsequent revision on 24 selected difficult requests | 12 → 22 | 4 / 7 / 13 |

In the first row, the sampler took up to three examples per distinct cue from the 200 questions. Six additional controls with identical inputs passed and tied both ways. Mean input rose by 42 tokens. Mean visible output fell from 350 to 200 tokens, and the 90th percentile fell from 660 to 430. The model still missed parts of four requests it previously covered. The wording in the second row encouraged irrelevant examples. I dropped it and both extra reminders. Only 29 prompts changed in the first shorter trial, with 23 versus 26 complete passes. The later selected cases also had shorter static contracts, so that comparison cannot isolate a single sentence.

The final 48-question range check at this stage covered casual replies, uncertain claims, practical choices, short edits, writing, reasoning, notation and source use. It included 42 tool schemas but no execution. Removing and restoring just the applicable cue changed 18 requests, with 12 versus 15 complete passes. After correcting grading criteria for an equivalent reciprocal and a partial hint, a reversed review of the same answers gave 14 versus 15. Thirty identical-input controls scored 26 versus 26 in that review. The benefit in this group is uncertain.

A subsequent shared guidance change added 17 input tokens on average. These 48 pairs scored 36 versus 42 with preferences 6 / 26 / 16. Mean visible length fell from 145 to 134 tokens. Median length increased from 104 to 114. One case also received revised screen evidence guidance. Remaining problems included adding assumptions about a reporting period, a distracting statistical aside, a second unnecessary classification and an overfamiliar response to personal news.

The choice to put a worked line or label next to the claim draws on [Ginns’s review of spatial and temporal contiguity](https://eric.ed.gov/?id=EJ747512). [Research on text coherence and prior knowledge](https://www.tandfonline.com/doi/abs/10.1207/s1532690xci1401_1) motivates checking the reader’s missing link and varying depth. [Research on person-centered support](https://www.tandfonline.com/doi/abs/10.1080/10510974.2011.598208) and [listening in initial conversations](https://www.tandfonline.com/doi/abs/10.1080/10904018.2013.813234) motivates testing whether Bread responds to the actual experience. None of these studies establishes a word limit, an ideal chat style or an improvement in the reader’s learning from these outputs.

## Repeat these checks

Run the following from the repository root in PowerShell with Node 24, the dashboard dependencies and the Rust toolchain. The target directory stays separate from the desktop app. The standalone benchmark refuses to time a JavaScript fallback as Rust.

```powershell
cargo build --manifest-path native/Cargo.toml --target-dir .tmp/answer-runtime --release --locked -p breadboard-runtime-cli
$env:BREADBOARD_TEST_VECTOR_READER = (Resolve-Path .tmp/answer-runtime/release/breadboard-runtime.exe).Path
Set-Location dashboard
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types --test tests/semantic-native-hints.test.mjs tests/semantic-vector-hints.test.mjs tests/garden-grep.test.mjs tests/pdf-inspection-reuse.test.mjs
node --experimental-strip-types scripts/answer-clarity/compare-native-vectors.mjs --rows 138000 --trials 5 --worker
node --experimental-strip-types scripts/answer-clarity/compare-native-vectors.mjs --rows 96000 --trials 5 --worker --indexed
```

For the read-only local vector comparison add `--vectors` to the [Garden comparison](teaching-review.md#optional-read-only-measurements-on-a-local-profile) with the local embedding server. Use the same model as the index. The checked-in benchmark uses generated passages so it can also run without an existing library.

The following commands run in `dashboard`. Omit the URL for a dry run. Live calls may be metered. Replace PORT and WRITER with the local gateway port and a registered model. Use separate files for each experiment. Use [the reviewer and summary commands](teaching-review.md#paid-or-metered-model-comparisons) to compare saved outputs. Run each comparison in both presentation orders before interpreting small differences.

```sh
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/request-size/measure-request-size.mjs --check --dump-payload synthetic.json
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/tutor-replay.mjs --suite delivery --variant delivered --workers 1 --out delivery.json --dropped-out dropped.json --unabridged-out complete.json --url http://127.0.0.1:PORT/v1 --model WRITER --effort medium
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/tutor-replay.mjs --suite range --variant delivered --workers 1 --out range.json --without-cue-out shared.json --url http://127.0.0.1:PORT/v1 --model WRITER --effort medium
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/thread-dialogue.mjs --fixture synthetic.json --out thread.json --url http://127.0.0.1:PORT/v1 --model WRITER --effort medium
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/answer-clarity/source-dialogue.mjs --overview --out pages.json --url http://127.0.0.1:PORT/v1 --model WRITER --effort medium
```

Only use the synthetic fixture generated above. These checks use prepared conversations or simulated tools. Never supply a captured personal request as the fixture. Current ablations remove one component. They do not reconstruct an older release.
