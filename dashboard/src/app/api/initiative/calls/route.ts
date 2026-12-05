import db from "@/lib/db";
import { requireUserId } from "@/lib/server-auth";
import { apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers";
import { getInitiativeStore } from "@/lib/initiative/instance";
import { pollSuggestionCall, respondToSuggestionCall } from "@/lib/initiative/calls";

export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    const { action, receiver, id } = await readJsonBody(request, 1024);
    if (typeof receiver !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(receiver)) {
      return Response.json({ error: "Invalid call receiver." }, { status: 400 });
    }
    getInitiativeStore(); // Initialize the ledger before the first scheduler pass.
    if (action === "poll") return Response.json(pollSuggestionCall(db, userId, receiver));
    if (typeof id !== "number" || !Number.isSafeInteger(id) ||
        (action !== "answer" && action !== "decline" && action !== "spoken" && action !== "failed")) {
      return Response.json({ error: "Invalid call action." }, { status: 400 });
    }
    const result = respondToSuggestionCall(db, userId, receiver, id, action);
    return result ? Response.json(result) : Response.json({ error: "This call has ended." }, { status: 409 });
  } catch (error) { return apiErrorResponse(error); }
}
