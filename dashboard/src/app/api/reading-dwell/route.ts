import { NextResponse } from "next/server";
import db from "@/lib/db";
import { requireReadableClusterFromSlug, requireUserId, RouteError, routeErrorResponse } from "@/lib/server-auth";
import { requireSameOrigin } from "@/lib/request-origin";
import { withSqliteWrite } from "@/lib/sqlite-concurrency";
import { corsHeaders } from "@/lib/hermes/quartz-support";
import {
  cleanReadingText, countWords, gardenReadingSource, MAX_READING_REPORT_BYTES, parseReadingReport, READING_KINDS, readingSource,
  type ReadingKind,
} from "@/lib/reading-dwell";
import {
  ensureReadingDwellSchema, forgetReading, listReading, readingDwellSchemaCurrent, recordReading,
} from "@/lib/reading-dwell-store";

export const dynamic = "force-dynamic";

let schemaReady: Promise<void> | undefined;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = readingDwellSchemaCurrent(db) ? Promise.resolve() : withSqliteWrite(db, () => ensureReadingDwellSchema(db)).catch(error => {
      schemaReady = undefined;
      throw error;
    });
  }
  return schemaReady;
}

export function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: corsHeaders(request.headers.get("origin")) });
}

/** Garden pages report from the Garden reader's origin; the PDF viewer, the
 * chats and the desktop browser report from Breadboard itself. Each report is the signed-in
 * reader's own time, never anyone else's. */
export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  const headers: Record<string, string> = { ...corsHeaders(origin), "Cache-Control": "no-store" };
  try {
    if (!origin || headers["Access-Control-Allow-Origin"] !== origin) {
      requireSameOrigin(request, "This origin cannot record reading time.");
      if (origin) headers["Access-Control-Allow-Origin"] = origin;
    }
    const text = await request.text();
    if (text.length > MAX_READING_REPORT_BYTES) throw new RouteError(413, "Reading report is too large.");
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* Rejected below. */ }
    const report = parseReadingReport(body);
    if (!report) throw new RouteError(400, "Invalid reading report.");
    const userId = report.kind === "garden"
      ? (await requireReadableClusterFromSlug(gardenReadingSource(report.source)!.gardenSlug)).userId
      : await requireUserId();
    if (report.kind === "chat") {
      // Only the reader's own saved Bread answers. The stored message, not the
      // page, says how long it is and which chat it belongs to.
      const answer = db.prepare(`
        SELECT m.content, c.title FROM conversation_messages m
        JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ? AND m.role = 'assistant' AND c.user_id = ?
      `).get(Number(report.source.slice("msg_".length)), userId) as { content: string | null; title: string | null } | undefined;
      if (!answer) throw new RouteError(404, "That answer is not in your chats.");
      report.title = cleanReadingText(answer.title, 300);
      for (const section of report.sections) section.words = countWords(answer.content ?? "");
    }
    await ensureSchema();
    await withSqliteWrite(db, () => recordReading(db, userId, report));
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    const response = routeErrorResponse(error);
    for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
    return response;
  }
}

function requestedKind(value: unknown): ReadingKind | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !READING_KINDS.includes(value as ReadingKind)) throw new RouteError(400, "Invalid reading kind.");
  return value as ReadingKind;
}

export async function GET(request: Request) {
  try {
    requireSameOrigin(request, "Reading time can only be read from Breadboard.");
    const userId = await requireUserId();
    const params = new URL(request.url).searchParams;
    const kind = requestedKind(params.get("kind"));
    const since = Number(params.get("since") ?? 0);
    const limit = Number(params.get("limit") ?? 100);
    if (!Number.isFinite(since) || !Number.isFinite(limit)) throw new RouteError(400, "Invalid reading query.");
    await ensureSchema();
    return NextResponse.json({ items: listReading(db, userId, { kind, since, limit }) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

/** Clearing browser history also clears what was recorded about reading those pages. */
export async function DELETE(request: Request) {
  try {
    requireSameOrigin(request, "Reading time can only be cleared from Breadboard.");
    const userId = await requireUserId();
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const kind = requestedKind(body?.kind);
    if (!kind) throw new RouteError(400, "A reading kind is required.");
    let source: string | undefined;
    if (body?.source !== undefined) {
      source = readingSource(kind, body.source) ?? undefined;
      if (!source) throw new RouteError(400, "Invalid reading source.");
    }
    await ensureSchema();
    const removed = await withSqliteWrite(db, () => forgetReading(db, userId, kind, source));
    return NextResponse.json({ removed }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return routeErrorResponse(error);
  }
}
