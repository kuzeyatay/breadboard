import { NextResponse } from "next/server";
import {
  apiErrorResponse,
  readJsonBody,
  requireEnabled,
  ApiError,
} from "@/lib/hermes/route-helpers.ts";
import { capabilityForInternalToolRequest } from "@/lib/hermes/tool-service-auth.ts";
import { tokenAllows, verifyCapabilityToken } from "@/lib/hermes/capability-token.ts";
import { documentExcerpt } from "@/lib/document-skills/reading.ts";
import {
  getRuntimeSessionById,
  recordAuditEvent,
  runtimeExternalSessionId,
} from "@/lib/hermes/runtime-store.ts";
import {
  findSkillBySlug,
  listSkillFiles,
  readSkillFile,
} from "@/lib/document-skills/store.ts";

export const dynamic = "force-dynamic";

// Model-invoked reader for exact sources, their indexes and study aids.
//
// Authority comes from the capability token minted for this runtime session,
// and the owning user is resolved from the session row: a model-supplied slug
// can only ever reach a skill built by the user whose turn this is.
export async function POST(request: Request) {
  try {
    requireEnabled();
    const rawToken = capabilityForInternalToolRequest(request);
    const verified = verifyCapabilityToken(rawToken);
    if (!verified.ok || !tokenAllows(verified.token, { tool: "document_skill_read" })) {
      throw new ApiError(
        403,
        "document_skill_capability_denied",
        "Reading document skills is not authorized.",
      );
    }
    const session = getRuntimeSessionById(Number(verified.token.breadboardSessionId));
    if (
      !session ||
      session.user_id === null || session.user_id !== verified.token.userId ||
      runtimeExternalSessionId(session) !== verified.token.hermesSessionId
    ) {
      throw new ApiError(
        403,
        "document_skill_session_scope_mismatch",
        "Document skill session scope is invalid.",
      );
    }

    const body = await readJsonBody(request, 16 * 1024);
    const args =
      body.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    const slug = typeof args.slug === "string" ? args.slug.trim() : "";
    if (!slug) {
      throw new ApiError(400, "document_skill_slug_required", "slug is required.");
    }

    const record = findSkillBySlug(session.user_id, slug);
    if (!record || record.status !== "ready") {
      return NextResponse.json({
        ok: false,
        tool: "document_skill_read",
        error: `No ready document skill named "${slug}". Only the skills listed in this turn's context can be read.`,
      });
    }

    // Enumerating a book stats every part. Only discovery or a missing file
    // needs the inventory. Reading one named part takes a single lookup.
    const files = () => listSkillFiles(slug).map(file => file.path);
    const requested = typeof args.file === "string" ? args.file.trim() : "";
    if (!requested) {
      // No file named: answer with the map rather than guessing which one the
      // model wanted.
      return NextResponse.json({
        ok: true,
        tool: "document_skill_read",
        data: { slug, title: record.title, files: files() },
      });
    }

    const content = readSkillFile(slug, requested);
    if (content === null) {
      return NextResponse.json({
        ok: false,
        tool: "document_skill_read",
        error: `"${requested}" is not a file in this skill.`,
        data: { files: files() },
      });
    }

    const excerpt = documentExcerpt(content, args.offset);
    if (!excerpt) throw new ApiError(400, "document_offset_invalid", "Use an offset within this file, such as the returned nextOffset.");
    recordAuditEvent({
      eventType: "document_skill.read",
      runtimeSessionId: session.id,
      userId: session.user_id,
      gardenId: session.garden_id,
      payload: { slug, file: requested, offset: excerpt.offset, truncated: excerpt.truncated },
    });
    return NextResponse.json({
      ok: true,
      tool: "document_skill_read",
      data: {
        slug,
        file: requested,
        title: record.title,
        ...excerpt,
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
