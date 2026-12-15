"use client";
import { memo } from "react";
import dynamic from "next/dynamic";

import { ArrowUpRight, ListMusic } from "lucide-react";
import BambuPrintCard from "./bambu-print-card";
import ProductCarousel from "./product-carousel";
import GardenNavigator from "./garden-navigator";
import ChatSearchResults from "./chat-search-results";

// The OpenUI library, maps and charts load only when a chat has such an answer.
import PlacedInAnswer from "./placed-in-answer";
import CompanionPlaceholder from "./companion-placeholder";
const OpenUiAnswer = dynamic(() => import("./openui-answer"), {
  ssr: false, loading: () => <CompanionPlaceholder kind="view" />,
});
import {
  type GenerativeUiAction,
  type GenerativeUiResource,
} from "@/lib/generative-ui/contracts.ts";
import { mergeProductCarousels, picturesOntoProducts } from "@/lib/generative-ui/product-merge.ts";

interface Props {
  resources: GenerativeUiResource[];
  conversationPublicId?: string | null;
  legacyChatSessionId?: number | null;
  onAction: (action: GenerativeUiAction) => void;
  /** A button inside an interactive answer asked the assistant something. */
  onFollowUp?: (text: string) => void;
  activeProductComparison?: {
    resourceId: string;
    productIds: readonly string[];
  } | null;
  /**
   * Draw only the product row, or everything but it. A surface that puts the
   * products above the answer's text and the rest below renders this twice.
   */
  only?: "products" | "rest";
}
/** The only component registry. Resource payloads never choose an import. */
function GenerativeUiRenderer({
  resources,
  conversationPublicId,
  legacyChatSessionId,
  onAction,
  onFollowUp,
  activeProductComparison = null,
  only,
}: Props) {
  // The products of one answer are one row, however many searches found them.
  // ...and a product's picture is on its card, not in a separate strip under the row.
  const { resources: shown, mergedIds } = mergeProductCarousels(picturesOntoProducts(resources));
  return shown.filter((resource) => !only || (resource.renderer === "product-carousel") === (only === "products")).map((resource) => {
    switch (resource.renderer) {
      case "spotify-playlist-card":
        return (
          <a
            key={resource.id}
            href={`https://open.spotify.com/playlist/${resource.data.playlistId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="group mb-4 flex items-center gap-3 rounded-2xl border border-[var(--line)] bg-[var(--paper-raised)] p-4 text-[var(--ink-heading)] hover:border-[var(--botanical)]"
          >
            <ListMusic aria-hidden className="size-6 shrink-0 text-[var(--botanical)]" />
            <span className="min-w-0 flex-1">
              <strong className="block break-words">{resource.title}</strong>
              <span className="text-xs text-[var(--ink-muted)]">
                {resource.data.trackCount} {resource.data.trackCount === 1 ? "track" : "tracks"}
              </span>
            </span>
            <span className="flex items-center gap-1 text-sm">Open in Spotify <ArrowUpRight aria-hidden className="size-4 shrink-0" /></span>
          </a>
        );
      case "bambu-print-card":
        return ((conversationPublicId === resource.data.conversationPublicId) || (!conversationPublicId && Boolean(legacyChatSessionId))) ? <BambuPrintCard key={resource.id} resource={resource} legacyChatSessionId={legacyChatSessionId} /> : null;
      case "product-carousel":
        return (
          <ProductCarousel
            key={resource.id}
            resource={resource}
            onAction={onAction}
            activeCompareProductIds={
              activeProductComparison && (mergedIds.get(resource.id) ?? [resource.id]).includes(activeProductComparison.resourceId)
                ? activeProductComparison.productIds
                : []
            }
          />
        );
      case "garden-navigator":
        return <GardenNavigator key={resource.id} resource={resource} />;
      case "chat-search-results":
        return <ChatSearchResults key={resource.id} resource={resource} />;
      case "openui-answer":
        return (
          <PlacedInAnswer key={resource.id} anchor={resource.data.placeAfter}>
            <OpenUiAnswer resource={resource} onFollowUp={onFollowUp} />
          </PlacedInAnswer>
        );
    }
  });
}

// Rows re-render on every streamed token; this one only when its own props change.
export default memo(GenerativeUiRenderer);
