import { NextResponse } from "next/server";
import db from "@/lib/db.ts";
import { requireUserId, RouteError } from "@/lib/server-auth.ts";
import { ConversationStoreError, getConversationForLegacyChatSession, getConversationForUser } from "@/lib/conversations/store.ts";
import { chatFilePatch, listChatFileChanges } from "@/lib/agent-edits/chat-edit-store.ts";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const user = await requireUserId();
    const params = new URL(request.url).searchParams;
    const publicId = params.get("conversationId");
    const legacy = Number(params.get("chatSessionId"));
    if (!publicId && !(Number.isSafeInteger(legacy) && legacy > 0)) throw new RouteError(400, "conversation_required");
    const conversation = publicId ? getConversationForUser(publicId, user) : getConversationForLegacyChatSession(legacy, user);
    const options = { headers: { "cache-control": "private, no-store" } };
    if (!params.has("edit")) return NextResponse.json({ files: listChatFileChanges(db, conversation.id) }, options);
    const patch = chatFilePatch(db, conversation.id, Number(params.get("edit")));
    if (patch === undefined) throw new RouteError(404, "edit_not_found");
    return NextResponse.json({ patch }, options);
  } catch (error) {
    if (error instanceof RouteError || error instanceof ConversationStoreError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Could not read the file changes." }, { status: 500 });
  }
}
