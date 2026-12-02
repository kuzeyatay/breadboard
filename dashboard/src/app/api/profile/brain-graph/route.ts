import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/server-auth.ts";
import { dashboardReadWorker } from "@/lib/dashboard-read-worker.ts";

export const dynamic = "force-dynamic";

const readGraph = dashboardReadWorker<{ userId: number; query: string; revisionOnly: boolean; knownRevision?: string; gzip: boolean }, Uint8Array<ArrayBuffer>>(
  "scripts/brain-graph-read-worker.mjs", "Knowledge map", 180_000,
);

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store, no-cache, max-age=0, must-revalidate",
  Vary: "Cookie, Accept-Encoding",
};

function errorResponse(error: unknown): NextResponse {
  const value = (error as { status?: unknown } | null)?.status;
  const status = typeof value === "number" && value >= 400 && value < 600 ? value : 500;
  const message =
    status === 401
      ? "Sign in to view your Thought Topology."
      : status === 404
        ? "That Thought Topology scope is not available."
        : status < 500
          ? "That Thought Topology request is not valid."
          : "Thought Topology could not be loaded.";
  return NextResponse.json({ error: message }, { status, headers: PRIVATE_HEADERS });
}

export async function GET(request: Request) {
  try {
    const userId = await requireUserId();
    const { searchParams } = new URL(request.url);
    const query = new URLSearchParams();
    for (const key of ["scope", "organization"]) {
      const value = searchParams.get(key);
      if (value !== null) query.set(key, value);
    }
    const revisionOnly = searchParams.get("revisionOnly") === "1";
    const knownRevision = searchParams.get("knownRevision")?.slice(0, 64);
    const gzip = !revisionOnly && (request.headers.get("accept-encoding") ?? "").split(",").some(token => {
      const [encoding, weight] = token.trim().toLowerCase().split(/\s*;\s*/);
      return encoding === "gzip" && (weight === undefined || Number(weight.replace(/^q\s*=\s*/, "")) > 0);
    });
    const body = await readGraph({ userId, query: query.toString(), revisionOnly, knownRevision, gzip }, request.signal);
    const headers = new Headers({ ...PRIVATE_HEADERS, "Content-Type": "application/json" });
    if (gzip) headers.set("Content-Encoding", "gzip");
    return new Response(body, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
