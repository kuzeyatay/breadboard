// One strip of products per answer. Free of imports beyond types: the chat
// renderer and its tests both use it.
//
// The agent often searches once per product it recommends, and every search
// attaches its own carousel, so an answer recommending three keyboards showed
// three stacked carousels of one oversized card each. The products of one
// answer belong in one row.
import type { GenerativeUiResource, ProductSearchResource } from "./contracts.ts";

export interface MergedProducts {
  resources: GenerativeUiResource[];
  /** For each merged carousel, the ids of the carousels it stands for. */
  mergedIds: Map<string, string[]>;
}

/** All product carousels of an answer as one, in place of the first; everything else is untouched. */
export function mergeProductCarousels(resources: GenerativeUiResource[]): MergedProducts {
  const carousels = resources.filter((resource): resource is ProductSearchResource => resource.renderer === "product-carousel");
  const mergedIds = new Map<string, string[]>();
  if (carousels.length < 2) return { resources, mergedIds };
  const first = carousels[0];
  const products = [...new Map(carousels.flatMap((carousel) => carousel.data.products).map((product) => [product.url, product])).values()];
  const sources = [...new Map(carousels.flatMap((carousel) => carousel.data.sources).map((source) => [source.id, source])).values()];
  const merged: ProductSearchResource = {
    ...first,
    title: "Recommended products",
    // An action is offered only when every carousel offered it.
    actions: first.actions.filter((action) => carousels.every((carousel) => (carousel.actions as readonly string[]).includes(action))) as ProductSearchResource["actions"],
    data: { ...first.data, products, sources },
  };
  mergedIds.set(first.id, carousels.map((carousel) => carousel.id));
  return {
    resources: resources.flatMap((resource): GenerativeUiResource[] => (resource === first ? [merged] : resource.renderer === "product-carousel" ? [] : [resource])),
    mergedIds,
  };
}
