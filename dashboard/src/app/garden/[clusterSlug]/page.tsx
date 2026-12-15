import type { Metadata } from 'next';
import { cache } from 'react';
import { getServerSession } from 'next-auth/next';
import { redirect, notFound } from 'next/navigation';
import { authOptions } from '@/lib/auth-options';
import BackLink from '@/app/components/back-link';
import GardenReaderPath from '../garden-reader-path';
import { getReadableCluster } from '@/app/actions/clusters';
import NewNoteButton from '@/app/components/new-note-button';
import FastReadButton from '@/app/components/fastread-button';
import NavbarFlowerWind from '@/app/components/navbar-flower-wind';
import { resolveGardenNoteSlug } from '@/lib/garden-note-navigation';
import { spacesEditHref } from '@/lib/office/types';
import { isSpacesRootGarden } from '@/lib/spaces/root-garden';
import { resolveQuartzBaseUrl } from '@/lib/quartz-url';
import { ensureGardenPublicationForView } from '@/lib/quartz-publish';
import { openQuartzViewLease } from '@/lib/quartz-view-lease';
import {
  getNavbarFlowers,
  getNavbarShortcuts,
} from '@/lib/profile/navbar-shortcuts-store.ts';
import GardenClient from './garden-client';
import GardenSettingsButton from '../garden-settings-button';

// Metadata and the page must read the same saved name and enforce the same access.
const getGardenPageData = cache(async (clusterSlug: string) => {
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect('/auth/login');
  const userId = Number((session.user as { id?: string }).id);
  const cluster = await getReadableCluster(userId, clusterSlug);
  if (!cluster) notFound();
  return { userId, cluster };
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ clusterSlug: string }>;
}): Promise<Metadata> {
  const { clusterSlug } = await params;
  const { cluster } = await getGardenPageData(clusterSlug);
  return { title: cluster.name };
}

export default async function GardenPage({
  params,
  searchParams,
}: {
  params: Promise<{ clusterSlug: string }>;
  searchParams: Promise<{ note?: string; chat?: string; file?: string; fileGarden?: string; ask?: string }>;
}) {
  const { clusterSlug } = await params;
  const { note, chat, file, fileGarden, ask } = await searchParams;
  const { userId, cluster } = await getGardenPageData(clusterSlug);

  // Old bookmarks, direct file links and saved chats may still point at the
  // owner's hidden storage Garden. Resolve these before starting Quartz.
  if (cluster.isOwner && isSpacesRootGarden(cluster) &&
      typeof file === 'string' && file && (!fileGarden || fileGarden === clusterSlug)) {
    const href = spacesEditHref(
      { id: file, gardenId: clusterSlug, gardenName: cluster.name },
      typeof ask === 'string' ? ask : undefined,
    );
    redirect(chat === '1' ? `${href}&chat=1` : href);
  }

  // Older search cards stored only the filename while newer cards carry the
  // full nested page path. Resolve both forms here so saved conversations and
  // freshly retrieved results open the same real Quartz page.
  const contentPath = process.env.QUARTZ_CONTENT_PATH;
  const resolvedNote = note && contentPath
    ? resolveGardenNoteSlug(contentPath, clusterSlug, note)
    : undefined;
  const canonicalNote = resolvedNote ?? note;

  // Read on the server so the navbar is right on first paint rather than
  // growing a button after hydration.
  const { fastRead } = getNavbarShortcuts(userId);

  // Take the Quartz view lease here, inside the Server Component, so the wait
  // for publication and service start belongs to the global blue progress bar
  // and the frame receives its source on first paint instead of showing a
  // loading state of its own.
  // A Garden written while publication was failing has no page in the
  // published tree, and nothing the reader itself does would ever create
  // one. Publish it before the frame is handed a URL, so the wait belongs
  // to the global blue progress bar rather than becoming a dead 404.
  await ensureGardenPublicationForView(userId, clusterSlug);

  const quartzViewId = await openQuartzViewLease(userId);

  return (
    <div className="h-screen bg-gray-950 text-white flex flex-col overflow-hidden">
      <header className="breadboard-flower-navbar relative flex items-center justify-between gap-4 px-6 py-3.5 border-b border-gray-800 shrink-0">
        <NavbarFlowerWind showFlowers={getNavbarFlowers(userId)} />
        <GardenReaderPath slug={clusterSlug} name={cluster.name} backFallback={
          <BackLink iconOnly
            fallbackHref={cluster.isOwner ? `/gardens/${clusterSlug}` : '/dashboard'}
            fallbackLabel={cluster.isOwner ? 'Back to workspace' : 'Back to gardens'}
          />
        } />
        <div className="relative z-10 flex items-center gap-2">
          {cluster.isOwner && <NewNoteButton clusterSlug={clusterSlug} />}
          {fastRead && <FastReadButton clusterSlug={clusterSlug} initialNote={canonicalNote} />}
          <GardenSettingsButton quartzOrigin={new URL(resolveQuartzBaseUrl()).origin} />
        </div>
      </header>

      <GardenClient
        readerOwner={process.env.NEXT_PUBLIC_BREADBOARD_GARDEN_READER === '1' && cluster.isOwner ? userId : undefined}
        clusterSlug={clusterSlug}
        clusterName={cluster.name}
        quartzBaseUrl={resolveQuartzBaseUrl()}
        quartzViewId={quartzViewId}
        note={canonicalNote}
        initialChatOpen={chat === '1'}
        trackPublicView={!cluster.isOwner && cluster.visibility === 'public'}
      />
    </div>
  );
}
