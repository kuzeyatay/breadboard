# Decisions API

Select **Decisions API → Decisions v1** at the top of Breadboard’s chat model picker. Ask a question in ordinary language, attach images, or paste a JSON request. Decisions v1 uses GPT-6 Luna through the configured ChatMock gateway. It needs a connected account and a signed-in Breadboard session.

## Asking a question

Chat returns just the decision. “Should I quit my job?” gets `Yes` or `No`, even when details are missing. “Which image shows the larger number, first or second?” gets the selected option. Ask for a probability to see a percentage. A rating returns a number. A batch returns one value per question in order. A safety refusal returns `X`.

Most plain requests take one model call. The question, any selected evidence and the images travel together. Ordinary decisions skip agent tools, automatic knowledge map searches, page content and background research. A short clarification can be applied directly to the preceding yes/no question. Other follow-ups can request a short excerpt from the current conversation. A request to use older chats can search permitted history when personalization is enabled. Temporary conversations and shared rooms cannot search private history. A lookup adds at most one more model call.

The **standalone endpoint** and **typed JSON questions in chat** skip automatic history lookup entirely. A chat still saves its transcript according to that chat’s settings. The standalone endpoint does not create a chat.

## Sending a request from Breadboard

Send JSON to `POST /api/decisions` with the signed-in session. This example runs on the same origin as Breadboard.

```js
async function decide(body) {
  const response = await fetch("/api/decisions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error ?? "Decision failed")
  return result
}

const reply = await decide({ question: "Which is larger, 42 or 73?" })
console.log(reply.text)
```

A plain request returns `model`, `action`, `text`, `usage` and, for an evaluation, `answers`. The action is `evaluate` or `refuse`. Read `text` for the decision alone. For a yes/no recommendation the numeric value measures support for saying yes. It does not predict the outcome of taking the action. To require a particular answer shape, supply the type yourself.

```js
const result = await decide({
  input: "Eight pens arrived. Six were blue and two were red. The review said good.",
  questions: [
    { name: "quantity", type: "predicate", question: "More than five pens arrived." },
    { name: "color", type: "choice", question: "Which color was more common?", choices: ["red", "blue"] },
    { name: "rating", type: "score", question: "Rate the review.", levels: ["poor", "good", "excellent"] }
  ]
})
console.log(result.answers)
```

A single typed question can appear directly at the top level. Use `question` or `instructions` for its text. A batch accepts 1–12 questions with distinct names. Omitted names become `question_1`, `question_2` and so on. Up to four questions run concurrently, each in its own model request. The answer array follows the original order.

| Type | Input | Result |
| --- | --- | --- |
| `predicate` | A statement to assess | `probability` from 0 to 1 |
| `choice` | `choices` or `options` | The highest-probability `choice`, per-option `probabilities` and `confidence`. The first tied option wins. |
| `score` | Ordered `levels` or numeric `options` | A probability-weighted `score`, per-level `probabilities` and `confidence` |
| `refusal` | Any type | The question name and `type: "refusal"` |

Choice values accept strings, numbers, booleans and null. Use `{ value, description }` to explain a choice. The boolean `true` and string `"true"` remain distinct. Ordered levels start at zero and accept strings or `{ label, description }`. Numeric options use their actual values. For example, 75% on 2 and 25% on 8 yields 3.5. Confidence is a separate estimate of reliability. All probabilities and confidence values are model estimates without calibration guarantees.

## Images and other evidence

Use an inline PNG, JPEG, WebP or GIF data URL. Remote URLs and local file paths are rejected. Attach images to the whole request or to individual questions. Shared images come first. The endpoint accepts at most 12 images per question, 100,000 characters of shared text and a 16 MiB request body.

```js
const imageResult = await decide({
  images: [firstDataUrl, secondDataUrl],
  type: "choice",
  question: "Which image shows the larger number?",
  choices: ["First", "Second", "Equal"]
})
```

Use `input` for text, a JSON object or a list of blocks such as `{ type: "input_text", text }`, `{ type: "input_json", json }` and `{ type: "input_image", image_url }`. Optional `evidence` adds shared text.

The model ID is `decisions/decisions-v1`. Every Luna request uses a fresh session with tools, council mode, provider fallback and response storage disabled. Breadboard checks the returned model and instructions. Those checks cannot establish what the upstream service does internally. A malformed model answer fails the request. HTTP 400 indicates invalid input, 401 requires sign-in, 429 indicates a usage limit and 502 or 503 indicates a gateway or model problem.

## Tests

From `dashboard`, run `node --test tests/decisions.test.mjs tests/decisions-integration.test.mjs` for contract, isolation, route, persistence, retry and cancellation tests. Run `node --test tests/intelligence-menu-layout-ui.test.mjs` for the picker in a browser.

To time the standalone route and a saved turn against real Luna, set `BREADBOARD_DECISIONS_TEST_GATEWAY` to the running ChatMock loopback URL and run `node --test tests/decisions-integration.test.mjs`. This opt-in test sends sample questions and a three-turn conversation using the connected account. It uses a temporary database.
