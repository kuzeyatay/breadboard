# How other open-source projects do generative UI, and what Breadboard took from them

Researched on 30 November 2026 from primary sources (raw repository files, project docs and the two papers). Read in full: thesysdev/openui, CopilotKit/OpenGenerativeUI, Tambo, Morphic, Perplexica, Scira, Khoj, the Vercel AI SDK docs, the A2UI docs. Not read: open-intelligent-ui, assistant-ui, LibreChat, Open WebUI, MCP-UI, Hugging Face chat-ui, Onyx, LobeChat, Farfalle.

## 1. When to show a widget at all

**What others do.** None of the projects read decides after the fact whether a finished answer "deserves" a widget, which is what Breadboard did. They either let the answering model call a typed widget tool, or classify before answering with plain text as an explicit class.

| Project | Where the decision is made | Source |
|---|---|---|
| Vercel AI SDK | The model calls a tool; app code maps the tool to a component. | ai-sdk.dev, "Generative User Interfaces" |
| Tambo | Each component is a `show_component_*` tool. "It is not a requirement to call a UI tool after calling an informational tool." | `packages/backend/src/prompt/decision-loop-prompts.ts` |
| Perplexica | A classifier before the answer sets three flags for three fixed, data-backed widgets (weather, stock, calculation), each with narrow triggers. | `src/lib/prompts/search/classifier.ts` |
| CopilotKit OpenGenerativeUI | A router before the answer picks one of 13 presentation classes; the first is `text`. | `apps/agent/src/visualization_router.py`, `src/prompt.py` |
| Morphic | The model writes inline `spec` blocks in its markdown, with a skip list per block type. | `lib/render/prompt.ts` |
| OpenUI (the kit Breadboard uses) | Its default prompt always emits UI. It has no usefulness gate of its own. | `packages/lang-core/src/parser/prompt.ts` |

**Their "when not to" rules, quoted.**

- OpenGenerativeUI: "Choose text when a visual adds no value or required data is missing." "Use plain text for direct facts, writing, code, conversation, and simple advice." "Do not invent tools or call a tool just to make an answer look elaborate." "A static diagram is enough when interaction adds no value."
- Morphic: "Do NOT use source cards for explanations, single facts, how-to steps, side-by-side comparisons of attributes (use a table), writing, translation, or code tasks." "Do not repeat the same items as a bullet list."
- Claude artifacts prompt (a 2024 third-party copy, not published by Anthropic): not for "simple, informational, or short content" or a "one-off question". "Unnecessary use of artifacts can be jarring for users."

**What Breadboard does now.** Text is the default. The router must name what a view is for, from a closed list (numbers to change, a picture that was asked for, a physical system to step through, data to chart, practice that was asked for), and local rules refuse what the name does not justify: short follow-ups, writing tasks, a second view in the same thread. Each purpose is a precondition on the answer's content, as in Perplexica and OpenGenerativeUI, not a topic. Code: `dashboard/src/lib/generative-ui/companion-decision.ts`.

## 2. Relevant images

**What others do.**

| Project | Where images come from | How the query is formed | Filtering |
|---|---|---|---|
| Morphic | Tavily (with image descriptions), Brave image search, SearXNG | The model's own web search query | Images without a description are dropped; the model places 1 to 4 where relevant |
| Perplexica | SearXNG with Bing and Google image engines | A separate rewrite to a short standalone query | Requires source, URL and title; top 10 |
| Scira | Firecrawl image source | The model's search queries | Dedupe by domain and URL; drop images with no description |

None of them checks pixels or dimensions with a vision model. The filter worth copying is Morphic's: the model chooses from candidates that carry descriptions. Morphic's rules: "Only use image URLs taken verbatim from the search tool's 'images' array", "Never include irrelevant or decorative images".

**What Breadboard does now.** Pictures are found, never invented, in this order: figures from the user's own Garden documents (matched on the figure's own caption or description), the Wikipedia article with that exact title, then Breadboard's web image search with a title match and a size check. When anything other than an exact-title Wikipedia picture is in the list, a model call picks from the candidates by their captions, and "no picture is better than a loosely related one". Every picture is checked to load before it is attached. For ideas (as opposed to named things) only the user's own documents are searched. Code: `companion-photos.ts`, `garden-figure-index.ts`.

One difference from all of them: a self-hosted SearXNG would give whole-web image search without keys, but it is a service to run. Breadboard's existing keyless image search is used instead.

## 3. Judging whether generated UI is useful

- **Stanford, "Generative Interfaces for Language Models" (arXiv 2508.19227).** Pairwise human judgement on seven dimensions, including query-interface consistency, task efficiency and information clarity. Findings: UI is preferred most for data analysis and interactive tasks, weakest for math-heavy topics ("traditional linear text explanations remain effective in math-heavy contexts"), and chat "outperforms for easy and basic 'how-to' queries where additional tools impose unnecessary cognitive load."
- **Google, "Generative UI: LLMs are Effective UI Generators" (arXiv 2604.09577).** Pairwise overall preference turned into ELO. No usefulness-versus-redundancy dimension. It names slow generation ("a minute or two") as the main limitation.

No ready-made rubric for "useful versus redundant" turned up, so Breadboard has its own, shared by the in-app review and the QA judge: ESSENTIAL, HELPFUL, REDUNDANT, DECORATIVE, CONFUSING. Only the first two are shown. The papers' findings match the rules above: derivations and how-to steps stay text; data, interactive and physical-system questions get a view. Code: `USEFULNESS_RUBRIC` in `companion-decision.ts`; QA in `dashboard/scripts/generative-ui/usefulness-eval.mjs`.

## What Breadboard still does differently

Breadboard still decides with a separate small model call around the answer, where most projects let the answering model call a widget tool. That keeps the main agent's prompt unchanged, at the cost of a second model call and of views arriving after the answer (about half a minute to a minute and a half in the running app). Moving the decision into the answering model, as Tambo and the Vercel AI SDK do, is the larger change this comparison points to and has not been made.
