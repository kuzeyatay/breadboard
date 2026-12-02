import { NextResponse } from "next/server";
import db from "@/lib/db";
import { requireUserId, RouteError, routeErrorResponse } from "@/lib/server-auth";
import { requireSameOrigin } from "@/lib/request-origin";
import { withSqliteWrite } from "@/lib/sqlite-concurrency";
import { pdfReadingPositionKey, validPdfPage } from "@/lib/pdf-reading-position";
import { ensurePdfReadingPositionSchema, readPdfReadingPosition, writePdfReadingPosition } from "@/lib/pdf-reading-position-store";

export const dynamic = "force-dynamic";
let schemaReady: Promise<void> | undefined;
function ensureSchema() {
  if (!schemaReady) {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'pdf_reading_positions'").get();
    schemaReady = exists ? Promise.resolve() : withSqliteWrite(db, () => ensurePdfReadingPositionSchema(db)).catch(error => {
      schemaReady = undefined;
      throw error;
    });
  }
  return schemaReady;
}

export async function GET(request: Request) {
  try {
    const userId = await requireUserId();
    const source = pdfReadingPositionKey(new URL(request.url).searchParams.get("source"));
    if (!source) throw new RouteError(400, "Invalid PDF source");
    await ensureSchema();
    return NextResponse.json({ page: readPdfReadingPosition(db, userId, source) }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    requireSameOrigin(request, "PDF reading positions must be saved from Breadboard");
    const userId = await requireUserId();
    const body = await request.json().catch(() => null);
    const source = pdfReadingPositionKey(body?.source);
    if (!source || !validPdfPage(body?.page) || !Number.isSafeInteger(body?.observedAt) || body.observedAt < 1) {
      throw new RouteError(400, "Invalid PDF reading position");
    }
    await ensureSchema();
    await withSqliteWrite(db, () => writePdfReadingPosition(db, userId, source, body.page, body.observedAt));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return routeErrorResponse(error);
  }
}
