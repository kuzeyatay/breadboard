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

const nameTokens = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The pictures of a photo strip ("pN = Figure(url, name, ...)"), or none when the program is anything else. */
function stripPictures(program: string): { url: string; name: string }[] {
  if (!program.startsWith("root = Col([strip])")) return [];
  const pictures: { url: string; name: string }[] = [];
  for (const line of program.split("\n")) {
    const match = /^p\d+ = Figure\((.*)\)$/.exec(line.trim());
    if (!match) continue;
    try {
      const [url, name] = JSON.parse(`[${match[1]}]`) as unknown[];
      if (typeof url === "string" && typeof name === "string" && /^https:\/\//.test(url)) pictures.push({ url, name });
    } catch { /* not a strip this app wrote */ }
  }
  return pictures;
}

/**
 * A product's picture belongs on its card. An answer could carry product
 * cards without pictures (the shop refused to be read) and, under them, a
 * strip of photos of those same products: the cards looked empty and the
 * photos repeated the row. Each card without a picture takes the photo that
 * names it (every word of the photo's name is in the product's title), and a
 * strip whose photos are all of products in the row is not shown again.
 */
export function picturesOntoProducts(resources: GenerativeUiResource[]): GenerativeUiResource[] {
  const carousels = resources.filter((resource): resource is ProductSearchResource => resource.renderer === "product-carousel");
  if (!carousels.length) return resources;
  const titles = carousels.flatMap((carousel) => carousel.data.products).map((product) => new Set(nameTokens(product.title)));
  const strips = new Map<string, { url: string; name: string }[]>();
  for (const resource of resources) {
    if (resource.renderer !== "openui-answer") continue;
    const pictures = stripPictures(String((resource.data as { program?: unknown }).program ?? ""));
    if (pictures.length) strips.set(resource.id, pictures);
  }
  if (!strips.size) return resources;
  const names = (picture: { name: string }, title: Set<string>) => {
    const words = nameTokens(picture.name);
    return words.length >= 2 && words.every((word) => title.has(word));
  };
  const pictures = [...strips.values()].flat();
  return resources.flatMap((resource): GenerativeUiResource[] => {
    if (resource.renderer === "product-carousel") {
      const carousel = resource as ProductSearchResource;
      return [{ ...carousel, data: { ...carousel.data, products: carousel.data.products.map((product) => {
        if (product.imageUrl) return product;
        const title = new Set(nameTokens(product.title));
        const picture = pictures.find((candidate) => names(candidate, title));
        return picture ? { ...product, imageUrl: picture.url } : product;
      }) } }];
    }
    const strip = strips.get(resource.id);
    // Every photo is of a product in the row: the row now shows them.
    if (strip && strip.every((picture) => titles.some((title) => names(picture, title)))) return [];
    return [resource];
  });
}
