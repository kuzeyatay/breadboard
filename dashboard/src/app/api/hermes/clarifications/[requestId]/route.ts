import { NextResponse } from "next/server";
import { answerClarification } from "@/lib/hermes/answer-clarification.ts";
import { requireUserId } from "@/lib/server-auth";
import {
  ApiError,
  apiErrorResponse,
  readJsonBody,
  requireEnabled,
  requireString,
} from "@/lib/hermes/route-helpers.ts";
export const dynamic = "force-dynamic";

const MAX_ANSWER_LENGTH = 20_000;

function parseAssistantContentOffset(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 2_000_000) {
    throw new ApiError(
      400,
      "invalid_assistant_content_offset",
      "The assistant response boundary is invalid.",
    );
  }
  return Number(value);
}

// POST: answer a mid-turn `clarify` question. The body carries the Breadboard
// runtime-session id (which the user owns) and the answer; the requestId in
// the path is the Hermes clarify id. The answer is relayed first — that is
// what unblocks the turn — and then written into the transcript as a course
// correction on the active response, so it survives reload like a steer does.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ requestId: string }> },
) {
  try {
    const userId = await requireUserId();
    requireEnabled();
    const { requestId } = await params;
    if (!requestId || requestId.length > 200) {
      throw new ApiError(400, "invalid_request_id", "Invalid clarify request id.");
    }
    const body = await readJsonBody(request);
    const answer = requireString(body.answer, "answer", MAX_ANSWER_LENGTH);
    const assistantContentOffset = parseAssistantContentOffset(
      body.assistantContentOffset,
    );

    return NextResponse.json(await answerClarification(userId, body.sessionId, requestId, answer, assistantContentOffset));
  } catch (error) {
    return apiErrorResponse(error);
  }
}
