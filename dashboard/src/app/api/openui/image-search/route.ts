// Ported from thesysdev/open-intelligent-ui (MIT, see lib/openui/LICENSE.open-intelligent-ui).
import { requireUserId, routeErrorResponse } from "@/lib/server-auth";
import { searchOpenUiImages } from "@/lib/openui/image-search";

export const runtime = "nodejs";

// Photo search for the Image component: Wikipedia lead images for the best
// matching articles, then Wikimedia Commons files. Runs on the server so the
// browser makes one same-origin request per description and results are cached.

const cache = new Map<string, string[]>();

export async function GET(req: Request) {
  try { await requireUserId(); } catch (error) { return routeErrorResponse(error); }
  const q = new URL(req.url).searchParams.get("q")?.replace(/\s+/g, " ").trim();
  if (!q || q.length < 2 || q.length > 200) return Response.json({ error: { message: "q must be 2 to 200 characters" } }, { status: 400 });
  let images = cache.get(q);
  if (!images) {
    try {
      images = await searchOpenUiImages(q);
    } catch {
      return Response.json({ error: { message: "Image search unavailable" } }, { status: 502 });
    }
    if (cache.size >= 500) cache.delete(cache.keys().next().value!);
    cache.set(q, images);
  }
  return Response.json({ images }, { headers: { "Cache-Control": "public, max-age=3600, s-maxage=86400" } });
}
