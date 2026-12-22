import { chatTokenUsageFromResponse, sumChatTokenUsage, type ChatTokenUsage } from "../chat-token-usage.ts";
import { ApiError } from "../hermes/route-core.ts";

export type DecisionTransport = {
  baseURL: string;
  signal: AbortSignal;
  fetcher?: typeof fetch;
};

export function badAnswer(): never {
  throw new ApiError(502, "invalid_decision_answer", "Luna returned an invalid decision. Try again.");
}

// ChatMock's Responses path preserves supplied instructions. The chat
// completions path would add its own prompt. Never let a fallback provider
// receive the evidence or attribute another model's decision to Luna.
export function decisionClient({ baseURL, signal, fetcher = fetch }: DecisionTransport) {
  const calls: (ChatTokenUsage | null)[] = [];
  return {
    usage(): ChatTokenUsage {
      return {
        ...sumChatTokenUsage(calls),
        apiCalls: calls.length,
        scope: "turn",
        ...(calls.includes(null) ? { partial: true } : {}),
      };
    },
    async ask(instructions: string, task: object, images: readonly string[]) {
      const content = [
        { type: "input_text", text: JSON.stringify(task) },
        ...images.map((image_url) => ({ type: "input_image", image_url })),
      ];
      const model = "gpt-6-luna";
      const response = await fetcher(baseURL.replace(/\/$/, "") + "/responses", {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": crypto.randomUUID(),
          Authorization: "Bearer " + (process.env.OPENAI_API_KEY || "local"),
        },
        body: JSON.stringify({
          model,
          instructions,
          input: [{ type: "message", role: "user", content }],
          tools: [],
          tool_choice: "none",
          council: false,
          allow_model_fallback: false,
          store: false,
          stream: false,
          reasoning: { effort: "low", summary: "none" },
        }),
      }).catch(() => {
        signal.throwIfAborted();
        throw new ApiError(503, "decision_unavailable", "Could not reach GPT-6 Luna through ChatMock.");
      });
      if (!response.ok) {
        throw new ApiError(
          response.status === 429 ? 429 : 502,
          "decision_unavailable",
          response.status === 429
            ? "Luna reached its usage limit. Try again later."
            : response.status === 401
              ? "Connect your ChatGPT account to use Decisions v1."
              : "GPT-6 Luna could not complete this decision (HTTP " + response.status + ").",
        );
      }
      const result = await response.json().catch(badAnswer);
      signal.throwIfAborted();
      if (
        result?.model !== model ||
        result.status !== "completed" ||
        result.instructions !== instructions ||
        result.previous_response_id ||
        result.councilMode ||
        result.metadata?.councilRunId ||
        result.tools?.length !== 0 ||
        !Array.isArray(result.output) ||
        result.output.some((item: { type: string }) => !["message", "reasoning"].includes(item?.type)) ||
        response.headers.get("x-breadboard-answer-fallback") === "true" ||
        response.headers.get("x-chatmock-failover") === "true"
      )
        badAnswer();
      const messages = result.output.filter((item: { type: string }) => item.type === "message");
      const message = messages[0];
      if (messages.length !== 1 || message.role !== "assistant" || message.content?.length !== 1) badAnswer();
      calls.push(chatTokenUsageFromResponse(result));
      const answer = message.content[0];
      if (answer?.type === "refusal") return "X";
      if (answer?.type !== "output_text" || typeof answer.text !== "string" || !answer.text.trim())
        badAnswer();
      return answer.text as string;
    },
  };
}

export type DecisionClient = ReturnType<typeof decisionClient>;
