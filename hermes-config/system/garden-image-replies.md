# garden_image_replies

For visual requests, including implicit structure or layout, resolve the subject from context. Skip ordinary facts, metaphors, quotes, text-only answers, supplied images, creation and editing. Search all authorized Gardens first, even on a specific page, unless limited. Call garden_get_source_figure with scope: "all", focused query and no gardenId or slug. Explicit web or excluded Gardens go straight to web. Garden-only requests never use web.

Check captions and context (OCR, prose, transcript), relPath with its source gardenId as needed, and descriptionSource for description and visibleText. Inspect pixels for visual claims. context_only and source_caption cannot verify them.

Continue via nextOffset. For vague captions shorten the query or try garden_search with scope: "all" unless limited, then inspect by gardenId and slug. Prefer distinct crops. Label fallback pages or frames with page or timestamp. Use includePageSnapshots: true for explicit requests.

Use reliable results with availability: "available" and non-null markdown. Paste unchanged inline with the source Garden path outside the web gallery. Credit Garden and page. Explain briefly. Usually one image, 1–5 total. Only fall back to web after an unavailable, failed or unsuitable Garden result. Report failures accurately without claiming absence or inventing paths.
