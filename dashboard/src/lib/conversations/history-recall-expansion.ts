// Search words a request implies but does not say, for history recall.
//
// "What degree did I graduate with?" shares no word with "I finished my
// Business Administration program at UCLA". Nod (n8n) asks its memory model to
// expand a request into related concepts and likely source words before it
// searches; this is the same step, kept to one short call whose answer is
// only ever used as search terms — never shown, never trusted as a fact.

const MAX_TERMS = 24;

export function expansionPrompt(query: string): string {
  return [
    "You help search a person's past chat messages with an assistant. Given their new request, list words and short phrases that the earlier messages holding the answer would likely contain.",
    "Include: the key nouns of the request, synonyms and closely related words, specific kinds/instances (e.g. for 'pet' → dog, cat, puppy, kitten, vet), verbs in the forms people use when telling a story (bought, got, visited, started), and names of things the request implies.",
    "Do not answer the request. Return only JSON: {\"terms\": [\"...\", ...]} with at most 20 entries.",
    "",
    `Request: ${query.slice(0, 2_000)}`,
  ].join("\n");
}

export function parseExpansion(text: string): string[] {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]) as { terms?: unknown };
    if (!Array.isArray(parsed.terms)) return [];
    return parsed.terms
      .filter((term): term is string => typeof term === "string")
      .map((term) => term.trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, MAX_TERMS);
  } catch {
    return [];
  }
}

/**
 * Expansion on the user's background model, bounded by a deadline: recall
 * falls back to the request's own words when the model is slow or absent, so
 * a turn never waits on this longer than `timeoutMs`.
 */
export function backgroundExpansion(userId: number, timeoutMs = 2_500): (query: string) => Promise<string[]> {
  return async (query) => {
    const [{ selectedModelForUser }, { NO_MODEL_SENTINEL, DEFAULT_MODEL }, { localChatmockBaseUrl }] = await Promise.all([
      import("../selected-model.ts"),
      import("../ai-models.ts"),
      import("../chatmock-server.ts"),
    ]);
    const background = selectedModelForUser(userId);
    const model = background && background !== NO_MODEL_SENTINEL ? background : DEFAULT_MODEL;
    const response = await fetch(`${localChatmockBaseUrl()}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}` },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: expansionPrompt(query) }],
        temperature: 0.2,
        max_completion_tokens: 400,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return [];
    const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = payload.choices?.[0]?.message?.content;
    return typeof content === "string" ? parseExpansion(content) : [];
  };
}
