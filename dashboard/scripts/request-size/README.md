# Checking Breadboard’s chat overhead

The [follow-up validation](../answer-clarity/validation-review.md#what-was-still-being-sent) separates the fixed request from history, tool results and measured provider usage.

Run this from `dashboard` with its dependencies and the Hermes and ChatMock virtual environments installed.

```sh
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/request-size/measure-request-size.mjs --check
node --import ./scripts/learn-worker-import-hook.mjs --experimental-strip-types scripts/request-size/measure-request-size.mjs --desktop --check
```

The script uses a temporary data directory and eight synthetic requests. It counts the dashboard system text, runtime base, ChatMock writing guidance and minified visible tool schemas with `o200k_base`. It excludes user messages, history, retrieved material, additional Hermes instructions and provider framing. Cache discounts and model-specific tokenization affect actual costs.

The check flags a new split in the shared prompt prefix, more than 5% total token growth, or component growth beyond 5% plus 200 characters. Use `--json` to investigate. Use `--write-baseline` only after reviewing the change and confirming the tools are still available.

The two runs read the development and desktop launcher templates respectively. Both use the same registry, provider tools and tokenizer. Each checks that the pinned schemas and three discovery functions are present. Both fail if the lists can no longer be read. They do not read a user's settings. The desktop result has its own baseline. Use `--desktop --variant delivered` for the same list in `answer-clarity/tutor-replay.mjs`.

## 22 December 2026 tool profiles

| Launcher | Registered | Deferred | Visible schemas including discovery | Schema tokens | Plain chat, total |
|---|---:|---:|---:|---:|---:|
| Development | 172 | 133 | 42 | 8,262 | ~13,290 |
| Desktop | 172 | 134 | 41 | 8,307 | ~13,340 |

The desktop build sends the browser, archive search and MCP tool definitions up front. The development launcher instead pins additional chat operations. Weather is already visible through the shared defaults. The three functions that find, describe and call deferred tools are added after registration. The shared system prefix was identical across the eight questions within each profile. Measurements below reflect earlier versions of the registry.

## 12 December 2026 comparison

All runs use the same tokenizer and the local tool registry, with 42 visible tools out of 171. The plain-chat question asks for the difference between a stepper motor and a servo.

| Input | Before | First reduction | Adaptive replies | Previous | [Current](../answer-clarity/dialogue-review.md) |
|---|---:|---:|---:|---:|---:|
| System text including writing guidance | 11,773 | 6,065 | 5,989 | 5,824 | 5,784 |
| Visible tool definitions | 12,777 | 8,300 | 8,300 | 8,300 | 8,300 |
| Total tokens | 24,550 | 14,365 | 14,289 | 14,124 | 14,084 |

Generated paths and expiry timestamps can shift a run by a few tokens.

The subsequent [technical explanation revision](../answer-clarity/technical-review.md) measured 14,080 tokens on the same plain-chat fixture with 42 visible tools. It kept the shared prefix identical across all eight requests.

The separate Garden replay used the 51 questions in `scripts/retrieval-eval.mjs`, eight local Gardens and no embeddings. The expected title appeared in 41 results in each run, including all four cross-Garden cases. Mean reciprocal rank rose from 0.540 to 0.579. Returned evidence fell from 656,207 to 542,725 characters. The replay measures page selection. It cannot establish answer accuracy or end-to-end latency.

## 20 December 2026 comparison

The same plain-chat fixture measured 13,153 tokens, including 8,247 for the visible tool definitions. All eight scenarios still shared a single stable prefix. The registry exposed 42 of 171 tools directly. The [runtime review](../answer-clarity/runtime-review.md) measures additional history, source reads and retrieval separately. A prompt-size check cannot establish a change in billed input or overall response time.

## Qualitative checks

- Ask whether two terms mean the same thing. Look for a direct distinction with a short reason. Follow with “Why?” and check that the missing step is explained.
- Ask for a derivation. Check the intuition, intermediate steps, and any requested format.
- Ask about a previous decision after correcting a number. Check that the answer distinguishes the correction from the earlier proposal.
- Ask about a topic that appears in two Gardens. Check that any link explains how the ideas correspond. Repeat with personalization disabled and in a Garden restricted to its own sources.
