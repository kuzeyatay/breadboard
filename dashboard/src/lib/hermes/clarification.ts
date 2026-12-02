export interface ClarificationPrompt {
  requestId: string;
  question: string;
  choices: string[];
  /** Absolute gateway deadline. Unlimited waits and older gateways omit it. */
  expiresAtMs?: number;
}

export function clarificationExpired(prompt: { expiresAtMs?: unknown }): boolean {
  return typeof prompt.expiresAtMs === "number" && prompt.expiresAtMs <= Date.now();
}

export function readPendingClarification(value: unknown): ClarificationPrompt | null {
  if (!value || typeof value !== "object") return null;
  const prompt = value as Partial<ClarificationPrompt>;
  if (!prompt.requestId || typeof prompt.requestId !== "string" ||
      typeof prompt.question !== "string" || !prompt.question.trim() || clarificationExpired(prompt)) return null;
  return {
    requestId: prompt.requestId,
    question: prompt.question,
    choices: Array.isArray(prompt.choices) ? prompt.choices.filter((choice) => typeof choice === "string") : [],
    ...(Number.isFinite(prompt.expiresAtMs) ? { expiresAtMs: prompt.expiresAtMs } : {}),
  };
}
