/**
 * A fresh answer to an earlier question, for regenerating a response that is
 * not the newest one. `history` ends with the user message being re-asked and
 * holds nothing after it; the caller swaps the text into that one answer so
 * every later message stays exactly as it was.
 */
import { modelVerification } from "@/lib/hermes/evidence";

export async function regenerateResponseText(
  history: readonly { role: string; content?: string }[],
  model?: string | null,
) {
  const response = await fetch("/api/chat-regenerate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: history
        .filter((m) => (m.role === "user" || m.role === "assistant") && m.content?.trim())
        .map(({ role, content }) => ({ role, content })),
    }),
  });
  const body = (await response.json().catch(() => null)) as { content?: string; error?: string; answerModel?: string; usedFallback?: boolean } | null;
  if (!response.ok || typeof body?.content !== "string") {
    throw new Error(body?.error || "The response could not be regenerated.");
  }
  return { content: body.content, verification: modelVerification(body.answerModel, body.usedFallback) };
}

type AnswerVersions = NonNullable<import("@/app/components/hermes/use-agent-session").AgentMessage["contentVersions"]>;

/**
 * Saves a regenerated answer as a new version of that one message, the same
 * way on every chat surface (the Terminal and the Garden chat): the earlier
 * wordings stay behind the version arrows, every later message is untouched,
 * and the Garden mirror is updated with it. A regenerated answer is written
 * from the question, so the save never fails as "stale" against the wording
 * that was on screen.
 */
export async function saveRegeneratedAnswer(input: {
  conversationPublicId: string;
  clientMessageId: string;
  content: string;
  verification?: { answerModel?: string | null; usedFallback?: boolean };
}): Promise<{ content: string; versions: AnswerVersions }> {
  const response = await fetch(
    `/api/hermes/sessions/${encodeURIComponent(input.conversationPublicId)}/messages/${encodeURIComponent(input.clientMessageId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: input.content,
        regenerate: true,
        answerModel: input.verification?.answerModel ?? undefined,
        usedFallback: input.verification?.usedFallback,
      }),
    },
  );
  const body = (await response.json().catch(() => null)) as { content?: string; versions?: AnswerVersions; error?: string } | null;
  if (!response.ok || typeof body?.content !== "string" || !body.versions) {
    throw new Error(body?.error || "The regenerated response could not be saved.");
  }
  return { content: body.content, versions: body.versions };
}

/** Moves one answer to another of its stored versions. The server owns which is active. */
export async function selectAnswerVersion(input: {
  conversationPublicId: string;
  messageId: string;
  index: number;
}): Promise<{ content: string; versions: AnswerVersions; verification?: unknown } | null> {
  const response = await fetch("/api/humanizer/versions", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: input.conversationPublicId, messageId: input.messageId, index: input.index }),
  });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { content?: string; versions?: AnswerVersions; verification?: unknown } | null;
  return typeof body?.content === "string" && body.versions
    ? { content: body.content, versions: body.versions, verification: body.verification }
    : null;
}
