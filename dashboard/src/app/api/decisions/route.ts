import { requireUserId } from "@/lib/server-auth.ts";
import { apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers.ts";
import { resolveChatmockBaseUrl } from "@/lib/chatmock-server.ts";
import { decideRequest } from "@/lib/decisions/chat.ts";

export async function POST(request: Request) {
  try {
    await requireUserId();
    const body = await readJsonBody(request, 16 * 1024 * 1024);
    const { baseURL } = resolveChatmockBaseUrl(request);
    const result = await decideRequest(body, { baseURL, signal: request.signal });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
