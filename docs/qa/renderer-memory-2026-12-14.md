# Retained memory in Gardens and browser panes

14 December 2026 · Windows · Development builds and isolated browser tests

The [catalog and PDF assistant measurements](renderer-catalogs-2026-12-14.md) cover stale responses, editor startup and the cost of the first press.

## Attachment thumbnails

The [attachment card](../../dashboard/src/app/components/document-attachment-card.tsx) kept an entire text response alive through short strings in its thumbnail. The [file endpoint](../../dashboard/src/app/api/chat-attachments/files/[blobId]/view/route.ts) can supply up to 2 MiB of text per attachment. Repeated attachments in the composer could retain many such files even when their full previews had never opened.

The card now stops at 30 lines or 18 nonblank delimited rows and six cells per row, retaining the existing visible limits. For text of at least 32,768 characters it makes an independent copy of the miniature with `structuredClone`. Text inside the 120-pixel tile is bounded at 2,048 UTF-16 units per line or 512 per spreadsheet cell. Number detection uses the complete cell. The full viewer receives the original file. The per-document cache can still accumulate finished previews.

The [browser comparison](../../dashboard/scripts/measure-attachment-thumbnails.mjs) used the original and updated production builders, four alternating pairs for each format, and eight distinct 2 MiB multiline ASCII attachments per sample. Each context kept just the finished thumbnails alive. The [results](attachment-thumbnails-2026-12-14.json) are medians for the group of eight. Every thumbnail matched the original serialized output. Processing excludes fixture preparation, network transfer and JSON decoding.

| Format | Prior retained heap | New retained heap | Prior processing | New processing |
| --- | ---: | ---: | ---: | ---: |
| Plain text | 16.029 MiB | 0.032 MiB | 24.15 ms | 0.75 ms |
| CSV | 16.046 MiB | 0.043 MiB | 40.55 ms | 2.30 ms |
| Markdown | 16.033 MiB | 0.035 MiB | 24.50 ms | 2.90 ms |

Rerun with `node dashboard/scripts/measure-attachment-thumbnails.mjs --runs=4`. Two garbage collections preceded each heap sample. The harness overwrites the last regular-expression match to isolate references retained by the thumbnails. The test measures JavaScript heap, excluding transfer buffers, graphics, PDF rendering, the full dashboard and Windows commit. Empty Gardens receive no savings from this change.

### Oversized lines and first-page PDFs

The [additional samples](thumbnail-edge-cases-2026-12-14.json) include four alternating pairs of eight 2 MiB single-line log files. Median retained heap fell from 16.018 to 0.034 MiB. Building all eight took 1.70 and 2.05 ms respectively. All eight prefixes matched in every run. A separate 120 × 120 crop of the first preformatted line used the tile's scale and padding with a generic monospace font. Chromium painted the original 2 MiB line blank in all four trials. All four cropped results matched a readable 64 KiB reference pixel for pixel. This fixture excludes the rest of the composer and does not establish parity for every font or writing system.

The [PDF thumbnail reader](../../dashboard/src/app/components/document-attachment-card.tsx) now disables both automatic fetching and continuous streaming in PDF.js. It releases the temporary canvas after encoding and destroys the loading task even when opening fails. The full PDF viewer is unchanged. The [loopback comparison](../../dashboard/scripts/measure-pdf-thumbnail-streaming.mjs) used real workers and a synthetic two-page PDF with a 12 MiB image on the second page. Each trial started a new browser context. The first page rendered to identical pixels in every trial.

| Server and pairs | Median response body written, before / after | Median time to encoded thumbnail, before / after |
| --- | ---: | ---: |
| Range support, first 8 | 11.35 / 2.63 MiB | 112.35 / 115.10 ms |
| Range support, next 12 | 12.06 / 2.56 MiB | 117.00 / 115.70 ms |
| Range support, pooled 20 | 12.06 / 2.56 MiB | 116.20 / 115.10 ms |
| Full response only, 4 | 12.00 / 12.00 MiB | 148.70 / 133.60 ms |

Across the 20 range pairs, p95 was 148.5 ms before and 122.6 ms after. Successful writes include the cancelled prefix of the full response and any overlapping ranges. This measured 78.8% less transfer at the pooled median. Worker allocation can still depend on the complete file length. This test establishes neither a reduction in Windows commit nor the latency of opening the full document. The no-range check confirms fallback to one complete response in every case.

```powershell
node dashboard/scripts/measure-attachment-thumbnails.mjs --single-line --runs=4
node dashboard/scripts/measure-pdf-thumbnail-streaming.mjs --runs=8
node dashboard/scripts/measure-pdf-thumbnail-streaming.mjs --runs=12
node dashboard/scripts/measure-pdf-thumbnail-streaming.mjs --fallback --runs=4
```

## File previews

Every chat surface that imported the [artifact viewer](../../dashboard/src/app/components/hermes/artifact-viewer.tsx) also initialized the validators for five specialized file types. A Garden with no conversation still paid that cost. [The preview reader](../../dashboard/src/lib/hermes/artifact-text-preview.ts) now starts the requested parser alongside the existing document request. Ordinary text skips these imports. The renderer and URL have to match before the result is used. Cancelling the request also prevents a late module from replacing a newer preview. A failed module takes the same retry path as a failed read.

The [heap probe](../../dashboard/scripts/measure-artifact-schemas.mjs) compared the five previous imports with the actual new parser loader. Five fresh, isolated headless Chromium contexts per case loaded in-memory modules. The probe checked which files arrived and how many parsers survived, requested garbage collection and measured the change in V8 used heap from before module import. The table gives medians from the [35 samples](preview-heap-2026-12-14.json).

| Preview opened | Heap added, MiB | Saved against five imports, MiB |
| --- | ---: | ---: |
| Previous five imports | 7.285 | — |
| None | 0.035 | 7.251 |
| Hardware blueprint | 3.546 | 3.739 |
| Parametric CAD | 3.178 | 4.107 |
| ViMax | 2.323 | 4.962 |
| Vox Director | 2.377 | 4.908 |
| Social post | 0.919 | 6.366 |

Differences were calculated before rounding. This isolates module initialization in Chromium 159.0.4402.55. A renderer with an already-loaded dependency can save less. The experiment excludes parsing the document, time to load a cold module, graphics and Windows process commit. Rerun with `node dashboard/scripts/measure-artifact-schemas.mjs --browser --runs=5`.

The [Knowledge map panel](../../dashboard/src/app/profile/brain-map-panel.tsx) now imports its own 396,477-byte viewer stylesheet including the two embedded map fonts. The stylesheet remains a static dependency of the panel so it can arrive before the asynchronous canvas. The byte count measures the source file only. The prior global stylesheet applied it to login, Gardens and other pages without a map.

Closing a preview now releases the wait on a stalled parser import even if the body has already arrived. The browser test holds the module back and verifies prompt cancellation and successful later reads. First use of a specialized format can still wait on a cold chunk. Its cost in a rebuilt desktop has yet to be measured.

## Browser history

[The history store](../../dashboard/src/app/browser/browser-history-store.ts) now keeps one immutable snapshot for each desktop bridge in a renderer. A refresh with no changes reuses the rows. A newer read supersedes a stalled one. The final unsubscribe releases the snapshot and listeners. Each [drawer](../../dashboard/src/app/browser/browser-history-panel.tsx) retains its search, scroll position and expanded row count. The list is built ahead of time and unchanged entries reuse their React elements. Navigation and removal use the latest handlers for that pane.

After an edit the desktop normally sends its change notification before the command resolves. The store now reuses the resulting read and still refreshes if the notification never arrived.

In a first attempt, drawers built the list on demand. With one pane the median click through the second animation callback rose from 30.6 to 38.5 ms. The maximum increased from 32.6 to 49.3 ms. That version was discarded. The [measurements](renderer-history-2026-12-14.json) preserve that attempt separately from the following final comparison.

| Panes and measurement | Previous | Shared snapshot and prepared list |
| --- | ---: | ---: |
| 1 pane, heap before opening | 1.93 MiB | 1.91 MiB |
| 1 pane, heap after opening | 2.92 MiB | 2.64 MiB |
| 1 pane, click through second callback, median / max | 30.4 / 32.4 ms | 30.25 / 30.5 ms |
| 12 panes, history reads | 12 | 1 |
| 12 panes, heap before opening | 13.35 MiB | 4.78 MiB |
| 12 panes, heap after opening | 16.64 MiB | 5.68 MiB |
| 12 panes, click through second callback, median / max | 42.2 / 47.0 ms | 29.95 / 36.1 ms |

The [comparison](../../dashboard/scripts/measure-browser-history.mjs) used six order-rotated rounds per population, with 5,000 synthetic visits, a fresh headless context per sample and a simulated desktop bridge. It checked the first link and hit target, counted rows and required no extra read on opening. Heap is the median post-collection change since before panel mount. The optional intermediate variant shares the snapshot while retaining the previous rendering code. This isolates React, local cloning and layout. The experiment excludes the native IPC transport, slide animation, operating system memory and switching between actual tabs. A separate dashboard compilation ran during testing.

```powershell
foreach ($panes in 1,12) {
  node dashboard/scripts/measure-browser-history.mjs --baseline 994d39ffe84c010b82f265e9b51fd46b3195244d --runs 6 --panes $panes
}
```

## Hiding covered Gardens

**Keep the extra graphics policy off.** The [five-Garden diagnostic](covered-gardens-2026-12-14.json) did not qualify for a savings comparison. At the one-minute reading, both runs already hid three out of four Garden guests. After switching, two were hidden with the normal policy and three with the experiment. After the settling period, the control had dropped the prepared new-tab renderer, while the experiment retained it. The [comparison gate](../../qa/electron/summarize-residency.mjs) requires additional hidden surfaces at both checkpoints and the same renderer population. The separate compilation contributed to changing memory pressure.

All five documents survived in each run. Each accepted five initial return clicks, 50 alternating switches with first clicks, ten rapid selections with typing and twenty alternating compositor marker checks with clicks. The marker trials ran after all memory samples to avoid counting the cost of pixel readback. The shell's first matching captured pixel took 24.5 / 57.8 ms at median / p95 in the control and 19.1 / 95.8 ms in the experiment. The two runs sampled the outgoing color once and three times respectively, with no unexpected color samples. These small, unmatched trials cannot establish a change in real presentation latency. Sampling misses frames between reads. Input was sent directly to the target WebContents and the physical Windows pointer stayed untouched.

The first exploratory pair lacked a visibility difference after selecting the native controller. After warming several guests and allowing the native base to remain behind a full opaque app page, the next pair lost one renderer in the control. Neither pair included the later marker probe. The final diagnostic used the same [isolated shell build](../../qa/electron/build-residency-shell.mjs) for both runs with the existing 13 December standalone client. The dashboard changes above were tested separately. The [test](../../qa/electron/specs/investigation/tab-residency.spec.ts) operates on local fixtures in a disposable profile.

```powershell
$env:BREADBOARD_QA_RESIDENCY_SHELL = node qa/electron/build-residency-shell.mjs
if ($LASTEXITCODE -ne 0) { throw "Shell build failed" }
$env:BREADBOARD_QA_RESIDENCY = 'defaults'
$env:BREADBOARD_QA_DEFAULT_KEEP = '1'
$env:BREADBOARD_QA_RESIDENCY_SCENARIO = 'surfaces'
$env:BREADBOARD_QA_RESIDENCY_TABS = '5'
foreach ($mode in '0','1') {
  $env:BREADBOARD_QA_HIDE_SURFACES = $mode
  node qa/electron/run-qa.mjs --skip-desktop-build --project=investigation tab-residency.spec.ts --workers=1 --no-trace
  if ($LASTEXITCODE -ne 0) { break }
}
```

## Verification and release limits

The additional covered-surface policy remains opt-in via `BREADBOARD_HIDE_COVERED_SURFACES=1`. The catalog experiment (`NEXT_PUBLIC_BREADBOARD_GARDEN_CATALOG_ON_RETURN=1`) can defer four reads for a settled, empty private Garden while hidden. It also stays off until a matched return comparison. These changes leave the default resident set, idle period and foreground Liquid Glass settings alone. This pass did not remeasure animation FPS.

The focused checks passed in these groups.

- 87 tests covered thumbnail processing, preview loading, history, map wiring, Garden eligibility, client caches and the residency harness.
- Six browser and route checks covered delayed validation, error recovery, Knowledge, attachments and Terminal navigation.
- 29 desktop tests covered surface visibility, idle eligibility, restoration and the warm set.
- The isolated desktop shell built. The Electron QA type check and diagnostics on 12 touched dashboard modules passed. Scoped lint passed on the six history, thumbnail and preview-reader modules.

The wider test selection still has failures. Two checks in `artifact-panel-controls`, four in `inline-artifact-cards` and seven in `renderer-lifecycle` also failed when the previous viewer source was substituted in memory. That comparison kept the rest of the current checkout. A separate `netlist-viewer-ui` assertion looks for an SVG loading icon where the current loader uses a canvas. These checks were left intact.

At 14:08 local time the Windows preflight reported 23,058 MiB of free commit. The 26-tab test needed 14,848 MiB in addition to the 11,321 MiB reserve. A separate build was using approximately 17,823 MiB of commit. No reserve was waived. The existing standalone dashboard predates these changes. The [last completed 26-tab comparison](standalone-residency-2026-12-14.md) therefore remains the whole-app reference. A fresh standalone build and matched 15-minute, 30-minute and post-return measurements are outstanding.
