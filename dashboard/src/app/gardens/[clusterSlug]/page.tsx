import type { Metadata } from "next";
import { cache } from "react";
import { getServerSession } from "next-auth/next";
import { redirect, notFound } from "next/navigation";
import { authOptions } from "@/lib/auth-options";
import { getCluster, getReadableCluster } from "@/app/actions/clusters";
import db from "@/lib/db";
import { organizationClusterClause } from "@/lib/organizations/store";
import { getNavbarFlowers } from "@/lib/profile/navbar-shortcuts-store.ts";
import { wakeGardenMediaDrive } from "@/lib/media-drive-wake.ts";
import WorkspaceClient from "./workspace-client";

// Share the access check and saved name with metadata within each server render.
const getWorkspacePageData = cache(async (clusterSlug: string) => {
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect("/auth/login");

  const userId = Number((session.user as { id?: string }).id);
  // Try owner access first
  let cluster = await getCluster(userId, clusterSlug);
  let isOwner = true;

  if (!cluster) {
    // Fall back to chat-accessible gardens shared publicly or with one of the
    // organizations this account is in.
    const row = db
      .prepare(
        `SELECT * FROM clusters c
         WHERE c.slug = ? AND c.chat_accessible = 1
           AND (c.visibility = 'public'
                OR ${organizationClusterClause(userId, "c")})`,
      )
      .get(clusterSlug) as { id: number; name: string } | undefined;

    if (!row) notFound();

    // Re-fetch as a readable cluster for note counts and normalized settings.
    cluster = await getReadableCluster(userId, clusterSlug);
    if (!cluster) {
      // Build minimal cluster object from the row
      const fullRow = db
        .prepare("SELECT * FROM clusters WHERE slug = ?")
        .get(clusterSlug) as Record<string, unknown>;
      cluster = {
        id: fullRow.id as number,
        user_id: fullRow.user_id as number,
        name: fullRow.name as string,
        slug: clusterSlug,
        description: (fullRow.description as string | null) ?? null,
        visibility: "public",
        organization_id: null,
        border_color: (fullRow.border_color as string) ?? "#a9c1b1",
        card_width: Number(fullRow.card_width) || 392,
        card_height: Number(fullRow.card_height) || 244,
        chat_accessible: true,
        fork_allowed: Boolean(fullRow.fork_allowed),
        view_count: Number(fullRow.view_count) || 0,
        last_viewed_at: (fullRow.last_viewed_at as string | null) ?? null,
        folder: (fullRow.folder as string | null) ?? null,
        created_at: fullRow.created_at as string,
        noteCount: 0,
        isOwner: false,
        repo_connected: false,
        repo_name: null,
        graft_enabled: true,
        thought_topology_enabled: Boolean(fullRow.thought_topology_enabled),
      };
    }
    isOwner = false;
  }

  return { userId, cluster, isOwner, author: session.user.name ?? session.user.email ?? null };
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ clusterSlug: string }>;
}): Promise<Metadata> {
  const { clusterSlug } = await params;
  const { cluster } = await getWorkspacePageData(clusterSlug);
  return { title: cluster.name };
}

export default async function WorkspacePage({
  params,
  searchParams,
}: {
  params: Promise<{ clusterSlug: string }>;
  searchParams: Promise<{ chat?: string | string[]; learn?: string | string[] }>;
}) {
  const { clusterSlug } = await params;
  const { userId, cluster, isOwner, author } = await getWorkspacePageData(clusterSlug);
  // Start an idle external drive turning before a recording is clicked.
  wakeGardenMediaDrive(cluster.id, userId);
  const requested = await searchParams;
  const initialChatId = Array.isArray(requested.chat)
    ? requested.chat[0] ?? null
    : requested.chat ?? null;
  // A Learn notice links here with `?learn=1` so the panel it describes is
  // already open on arrival.
  const requestedLearn = Array.isArray(requested.learn)
    ? requested.learn[0]
    : requested.learn;
  const initialLearnPanelOpen = requestedLearn !== undefined && requestedLearn !== "0";

  return (
    <WorkspaceClient
      viewerUserId={userId}
      gardenId={cluster.id}
      clusterSlug={clusterSlug}
      clusterName={cluster.name}
      initialChatId={initialChatId}
      initialLearnPanelOpen={initialLearnPanelOpen}
      isOwner={isOwner}
      clusterVisibility={cluster.visibility}
      sharedAuthor={cluster.visibility === "organization" ? author : null}
      chatAccessible={cluster.chat_accessible}
      forkAllowed={cluster.fork_allowed}
      showNavbarFlowers={getNavbarFlowers(userId)}
    />
  );
}
