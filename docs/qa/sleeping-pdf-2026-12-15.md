# PDF pages in sleeping tabs

15 December 2026 · [Paired measurements](sleeping-pdf-2026-12-15.json)

**Leave the normal PDF cache intact.** Trimming five distant pages reduced estimated canvas storage by about 12 MiB in this fixture. Jumping back to one of them took an extra 40.5 ms at the median. A test limited to the first Next click would have missed that cost.

| Measure | Normal cache | Trim while asleep |
| --- | ---: | ---: |
| Estimated pixel storage before sleep | 24.3 MiB | 24.3 MiB |
| Estimated pixel storage after sleep | 24.3 MiB | 12.1 MiB |
| Sleep call, median / maximum | 0.3 / 0.7 ms | 1.2 / 1.6 ms |
| Next click to page 14 ready, median / maximum | 4.9 / 6.1 ms | 4.6 / 5.1 ms |
| Enter to page 6 ready, median / maximum | 4.0 / 5.9 ms | 44.5 / 51.1 ms |

The estimate sums the canvases' intrinsic widths times heights at four bytes per pixel. It measures neither Windows private commit nor GPU memory. The timing covers a trusted input event through the browser check for the rendered page in the right position. It excludes physical pointer travel and display presentation. These numbers cannot qualify a change under the 26-tab memory and first-click criteria.

## What was measured

The [runner](../../dashboard/scripts/measure-sleeping-pdf.mjs) used headless Edge 159.0.4402.55 and a [local viewer fixture](../../dashboard/tests/helpers/pdf-return.mjs). Each sample opened a fresh browser context with a 720 px viewer in an 1100 × 780 viewport. The same 21,472-byte generated document had 64 pages with distinct colors. After one warmup pair, ten pairs alternated order. The table uses the fifth and tenth ordered values per condition.

The [probe](../../dashboard/tests/helpers/pdf-cache.mjs) advanced to page 13 and waited for page 14 to render. Both groups started with pages 5–14 cached. Sleep was refused while visible. After coverage, a synthetic input on page 5 kept its unsaved value. The normal cache kept all ten pages. The trial retained pages 5 and 11–14. All five discarded canvases were disconnected and had zero width and height. Waking preserved the same page 13 canvas and the same reading record.

After clicking Next, the probe jumped to page 6. It cleared stale completion events for evicted pages so a fresh render had to finish. It checked the center pixel against page 6's color. Each sample read the document once and issued zero PDF writes.

## Implementation and reproduction

The [viewer](../../dashboard/src/app/gardens/[clusterSlug]/pdf/[slug]/pdf-viewer-client.tsx) registers the [tab lifecycle](../../dashboard/src/lib/tab-lifecycle.ts) for signed-in standalone Garden PDFs. Pending edits, saves, undo, tools and unfinished reading state prevent a safe snapshot. The [experiment](../../dashboard/src/lib/resource-experiments.ts) requires `NEXT_PUBLIC_BREADBOARD_TRIM_SLEEPING_PDF=1` at build time and a sleep request, which the desktop gates on `BREADBOARD_TAB_SLEEP=1`. The isolated fixture requests sleep directly after covering the document.

The [cache helper](../../dashboard/src/lib/pdf-page-cache.ts) uses PDF.js page-view destruction to release finished, distant canvases while retaining the document and registered page views for redraw. It preserves the current page, two neighbors on either side, a viewport of overscan, focused pages, forms and editors. The viewer skips pure XFA and nonempty annotation storage. The library itself is unchanged.

Run the [browser checks](../../dashboard/tests/dashboard-pdf-return-browser.test.mjs) and repeat the measurements from the repository root with a fresh output filename.

```sh
node --test --test-isolation=none dashboard/tests/dashboard-pdf-return-browser.test.mjs
node dashboard/scripts/measure-sleeping-pdf.mjs new-output.json
```
