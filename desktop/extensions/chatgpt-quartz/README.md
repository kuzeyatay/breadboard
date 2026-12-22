# ChatGPT visuals for Quartz

In a regular Breadboard browser tab, open **Extensions → Manage extensions → Load unpacked** and select this directory. To update an existing installation, use **Extensions → … → Reload extension**. Breadboard can stay open.

1. Let ChatGPT finish rendering the answer. Set any controls to the values you want to keep.
2. Open **Extensions → ChatGPT visuals for Quartz**, choose the answer by its preview and visual count, and click **Copy to Quartz**. This also activates the extension on an already-open conversation. Only answers ChatGPT has loaded are listed. For an older answer, scroll to it and reopen the menu.
3. In Quartz, press **Ctrl+V** in the body of **New Note** or an existing note in **Edit** mode. New Note shows the Markdown source (including long encoded chart data). Save and open it to see the rendered charts.

You can also click **Copy to Quartz** or the usual **Copy** under an answer, or select part of one answer including a visual and press **Ctrl+C**. After updating from an older release, refresh the ChatGPT tab once to replace old inline buttons and listeners.

On Breadboard builds that skip live previews above 300,000 characters, a large new note can temporarily show the heading **Note** and an empty body. Allow Quartz to finish building the page, open a different note, then reopen the saved note from the sidebar. There is no need to paste again.

ChatGPT cards, SVGs, canvases and readable images become snapshots. Interactive HTML widgets reopen with their original defaults in a sandboxed frame. Use read mode or select the object and choose **Interact** in edit mode. Charts using supported D3 v7 plotting functions can run offline. External services, additional libraries and remote icons may be unavailable. If a recognized visual cannot be read or exceeds the size limit, the extension inserts a link to the conversation and reports it. The link can include a private conversation ID. Review links before sharing a note.

The extension runs only on ChatGPT pages. It writes the same complete Markdown to `text/plain` and `text/x-breadboard-markdown`, with no background service or clipboard read permission. Pasting an answer with visuals into other text fields will include the encoded embeds too. All embeds live in the Markdown, so they can be reopened without the extension. Ordinary text selections and code-copy buttons retain their normal behavior.

## Verification

With the desktop, dashboard and Quartz dependencies installed, build the reader if needed with `node dashboard/scripts/build-quartz-reader.mjs`. Run `node --test desktop/tests/chatgpt-quartz.test.mjs` from the repository root. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to a local Chromium executable if needed.

The tests load the unpacked extension in temporary Chromium profiles and paste through the native clipboard. They use local ChatGPT fixtures and an in-memory note store, then render the saved Markdown with the Quartz reader. They check the popup, selection boundaries, undo, slider updates, offline D3 charts, native card snapshots, math, fallback links and plain-text paste.

The checked-in `plot-tools.js` contains compression and plotting helpers. Regenerate it with `node desktop/scripts/build-chatgpt-quartz.mjs` after changing the offline chart dependencies. The build uses the dashboard's installed esbuild, fflate and D3 packages.
