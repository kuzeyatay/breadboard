import { requireUserId } from "@/lib/server-auth";
import { apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers";
import { getInitiativeStore } from "@/lib/initiative/instance";
import { INITIATIVE_SOURCES } from "@/lib/initiative/gate";
import { invalidateRecommendations } from "@/lib/recommendations/service";

// A source preference belongs to the signed-in Breadboard user. This
// endpoint never reads Telegram recipients, finds messages or starts a pass.
function view(userId: number) {
  const {sources} = getInitiativeStore().settings(userId);
  return Response.json({sources}, {headers:{"Cache-Control":"private, no-store"}});
}

export async function GET() {
  try {
    return view(await requireUserId());
  } catch (error) { return apiErrorResponse(error); }
}

export async function PATCH(request: Request) {
  try {
    const userId = await requireUserId();
    const body = await readJsonBody(request, 2048);
    if (!INITIATIVE_SOURCES.some(key=>body.key===key) || typeof body.enabled !== "boolean") {
      return Response.json({error:"Choose a suggestion source and whether to enable it."}, {status:400});
    }
    getInitiativeStore().updateSettings(userId,{sources:{[String(body.key)]:body.enabled}});
    invalidateRecommendations(userId);
    return view(userId);
  } catch (error) { return apiErrorResponse(error); }
}
