import { officeSession, subscribeOfficeSession } from "@/lib/office/editor-sessions.ts";
import { encodeWire } from "@/lib/office/wire.ts";
import { requireUserId } from "@/lib/server-auth";
import { subscriptionEventStream } from "@/lib/subscription-event-stream.ts";

export const dynamic = "force-dynamic";

/** Everything the host pushes to the editor: webContents.send, dialogs, Garden versions. */
export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  let session;
  try { session = officeSession((await params).sessionId, await requireUserId()); }
  catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: (error as { status?: number }).status ?? 401 }); }
  const stream = subscriptionEventStream(request.signal, ": keepalive\n\n", 20_000, (send, end) =>
    subscribeOfficeSession(session, message => {
      send(`data: ${JSON.stringify(encodeWire(message))}\n\n`);
      if (message.type === "ended") end();
    }));
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
