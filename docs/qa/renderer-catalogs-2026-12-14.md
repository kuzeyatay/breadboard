# Catalog lifetime and PDF assistant readiness

14 December 2026 · Headless Edge 159.0.4402.55 on Windows · Generated data

**Enable expiry of stale responses. Keep both PDF startup experiments off.** Discarding expired entries frees data that the next read would have to replace anyway. Preparing the entire PDF panel on the first interaction adds a delay to a direct press. Holding only the speculative reads has a much smaller cost and saves very little heap in this fixture.

## Expired catalogs

The [commands](../../dashboard/src/lib/hermes/command-client-cache.ts) and [skills](../../dashboard/src/lib/hermes/skills-catalog-client-cache.ts) caches retain up to 32 entries each. The [agency catalog](../../dashboard/src/lib/hermes/agency-agents-client.ts) keeps one roster. Previously the caches could retain data indefinitely after the five-minute lifetime elapsed. Before the change, only a new read, replacement, eviction or explicit invalidation would remove that data.

The [shared timer](../../dashboard/src/lib/hermes/catalog-response-cache.ts) wakes on the next whole second at or after the earliest expiry. It checks the current entries, removes expired ones and stops when the maps are empty. Background throttling can delay cleanup. Reads still check the exact freshness deadline. The timer never fetches a replacement and never holds a reference to a replaced response. Rebuild with `NEXT_PUBLIC_BREADBOARD_CACHE_BOUNDS=0` to roll back the stale cache cleanups as a group.

The [measurements](catalog-expiry-2026-12-14.json) show median additional JavaScript heap bytes after garbage collection. Each row has six alternating pairs in fresh browser contexts. Each synthetic response held 64 items with a 512-character description suffix. The [runner](../../dashboard/scripts/measure-catalog-expiry.mjs) used a controlled clock, checked reuse one millisecond before expiry and measured again one second after expiry, before issuing any new reads. A subsequent [capacity check](../../dashboard/tests/catalog-expiry.test.mjs) verifies that an insertion can recover an expired slot before evicting a fresh entry when the timer is late.

| Responses | Fresh, rollback | Fresh, default | Expired, rollback | Expired, default | Released after expiry |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 command, 1 skills, 1 roster | 121,380 | 132,896 | 121,416 | 18,844 | 100 KiB |
| 32 commands, 32 skills, 1 roster | 2,496,116 | 2,519,052 | 2,496,152 | 38,544 | 2.34 MiB |

Fresh-state heap was slightly higher with cleanup enabled. Re-reading all entries caused exactly 3 or 65 new requests after expiry with either setting. The measured savings cover references held solely by these caches. A component displaying a loaded catalog may still retain that data. Windows private bytes and GPU commitment require separate measurements.

## PDF assistant

The [reader fixture](../../dashboard/tests/helpers/pdf-assistant-panel.mjs) mounts the production assistant and composer with simulated document content, API responses and routing. Each [comparison](../../dashboard/scripts/measure-pdf-panel.mjs) used six alternating pairs for direct presses and six more for presses with a 100 ms hover. Each reader then closed and reopened the assistant five times. All 48 first opens and 240 reopens reached the intended composer. Reopens preserved the same textarea and the typed draft.

The first two columns of results show medians for the 12 idle readers per arm at 1.4 seconds. Timing cells show median / nearest-rank p95 in milliseconds from a trusted pointer down to textarea focus. With six first opens per input method, the reported p95 is the slowest sample. It cannot establish a stable population p95. The timing excludes human reaction time and external input routing.

| Trial | Requests | Heap bytes | Direct press | Press after hover | Reopens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Panel control | 15 | 9,000,358 | 8.7 / 10.4 | 11.15 / 12.1 | 10.75 / 11.9 |
| [Prepare panel on intent](pdf-panel-2026-12-14.json) | 6 | 7,223,458 | 60.3 / 64.7 | 10.55 / 12.4 | 10.5 / 12.3 |
| Catalog control | 15 | 9,000,580 | 8.6 / 9.5 | 11.65 / 13.5 | 10.3 / 11.8 |
| [Prepare only catalogs on intent](pdf-catalog-2026-12-14.json) | 7 | 8,950,612 | 9.8 / 10.1 | 10.0 / 13.0 | 10.4 / 11.5 |

The full panel trial saved 1.69 MiB and removed three canvases before interaction. Timing only the click event would obscure the preparation between pointer down and click. Direct click-to-focus p95 changed from 9.6 to 11.3 ms, but the complete press took up to 64.7 ms. Median pointer entry to focus during the hover test grew from 127.1 to 178.45 ms, including the deliberate dwell.

The catalog trial kept all three canvases and the existing editor. The first interaction started four Settings requests and four catalog requests exactly once. It saved about 49 KiB with small responses. The experiment moves requests closer to opening the palette or Settings. Real service latency and first use of those controls still need testing. Neither trial changes tab switching or qualifies for the first-click allowance for 40% lower renderer and GPU commit.

The default [PDF assistant](../../dashboard/src/app/components/pdf-assistant.tsx) keeps both the editor and warmups. For a test build, set `NEXT_PUBLIC_BREADBOARD_PDF_PANEL_ON_INTENT` to `1` for the whole-panel trial or `catalog` for just the warmups. Remove the flag to restore the default. The [browser checks](../../dashboard/tests/pdf-assistant-panel-browser.test.mjs) cover keyboard use, retained input, saved drafts, restored conversations, URL and same-page launch, text selections, embedded readers and request counts.

## Import costs

A separate exploratory esbuild probe loaded the minified production imports in fresh contexts without mounting any UI. It excluded dynamic imports and substituted stubs for styles, server actions and each group under study. The median of three runs after garbage collection was 4,430 KiB for the PDF assistant and 4,980 KiB for a Garden. Omitting inline run cards reduced those figures to 4,222 and 4,780 KiB. Omitting the entire runtime panel in the PDF probe left 2,879 KiB. These estimates guided the mounted test. The app still loads the cards as before.

## Reproduction

Run from the checkout root with new output paths. The controlled clock, synthetic content and instrumented browser runs address individual features. Use the [desktop comparison](renderer-pressure-2026-12-14.md) for whole-process figures.

```powershell
node --test dashboard/tests/catalog-expiry.test.mjs dashboard/tests/pdf-assistant-panel-browser.test.mjs
node dashboard/scripts/measure-catalog-expiry.mjs catalog-new.json
node dashboard/scripts/measure-pdf-panel.mjs panel-new.json 1
node dashboard/scripts/measure-pdf-panel.mjs catalog-panel-new.json catalog
```
