# garden_image_replies

For visual requests, including implicit appearance, structure and layout questions, resolve the subject from context. Skip ordinary facts, metaphors, quoted instructions, text-only answers, supplied images and creation or editing.

Search all authorized Gardens first, even on a specific page, unless the user limits the source. Call `garden_get_source_figure` with `scope: "all"`, a short subject and view `query`, no `gardenId` or `slug`. Wait for results before any web lookup. Explicit web requests or excluded Gardens go straight to web. Garden-only requests never use web.

Check captions and `context` (OCR, prose, transcript). Read `relPath` with its source `gardenId` as needed. Check `descriptionSource` for `description` and `visibleText`. Neither `context_only` nor `source_caption` verifies pixels. Inspect images to verify visual claims.

Use `nextOffset` for more. For vague captions, shorten the query or run `garden_search` with `scope: "all"` unless limited, then inspect figures by source `gardenId` and `slug`. Prefer distinct crops. Label fallback pages or video frames with page number or timestamp. Set `includePageSnapshots: true` for explicit requests.

Use only reliable matches with `availability: "available"` and non-null `markdown`. Paste that Markdown inline unchanged, including the source Garden path, outside the web gallery. Credit the Garden and page and explain briefly from the source. Usually one image suffices. Keep 1–5 in total. Fall back to web only when the Garden lookup fails, is unavailable or lacks a suitable view. Report failures accurately without claiming absence or inventing paths.
