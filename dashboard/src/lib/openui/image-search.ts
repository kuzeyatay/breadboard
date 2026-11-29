// Ported from thesysdev/open-intelligent-ui (MIT, see lib/openui/LICENSE.open-intelligent-ui).
// Photo and figure search for the Image components: Wikipedia lead images for
// the best matching articles, then Wikimedia Commons files. Server-only.

const HEADERS = { "User-Agent": "open-intelligent-ui (https://github.com/thesysdev/open-intelligent-ui)" };
const SKIP = /\.svg|icon|logo|map|flag|seal|coat_of_arms|signature|diagram/i;
// A query that asks for a figure ("curse of dimensionality diagram") wants
// exactly what photo searches skip: diagrams, plots and drawings.
const FIGURE = /\b(diagram|figure|illustration|schematic|plot|graph|chart|drawing|map)\b/i;
const FIGURE_SKIP = /icon|logo|flag|seal|coat_of_arms|signature/i;
const WIDTH = 960;

type Page = { index?: number; thumbnail?: { source?: string }; imageinfo?: { thumburl?: string; url?: string; mime?: string }[] };

async function query(host: string, params: Record<string, string>): Promise<Page[]> {
  const url = `https://${host}/w/api.php?${new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params })}`;
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`${host} ${response.status}`);
  const data: { error?: unknown; query?: { pages?: Page[] } } = await response.json();
  // A rate limit comes back as 200 with an error body: throw so "no photos" is not cached for a day.
  if (data.error) throw new Error(`${host} error`);
  return (data.query?.pages ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

// Words that say what the photo shows; an article must share one with the query.
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3);

type TitledPage = Page & { title?: string };

export async function searchOpenUiImages(q: string): Promise<string[]> {
  const images: string[] = [];
  const figure = FIGURE.test(q);
  const skip = figure ? FIGURE_SKIP : SKIP;
  const add = (url: string | undefined) => {
    if (url && url.startsWith("https://") && !skip.test(url) && !images.includes(url)) images.push(url);
  };
  // The subject is what an article must be about: for a figure that is the
  // concept, not the word "diagram" (which would match "Feynman diagram").
  const subject = figure ? q.replace(new RegExp(FIGURE.source, "gi"), " ").replace(/\s+/g, " ").trim() || q : q;
  const wanted = new Set(words(subject));
  // A shortened search ("curse of") matches loosely, so its files must name
  // the subject in their title ("Arrow cursor" does not).
  const commons = async (search: string, titled = false) => {
    const files = await query("commons.wikimedia.org", { generator: "search", gsrsearch: search, gsrnamespace: "6", gsrlimit: "6", prop: "imageinfo", iiprop: "url|mime", iiurlwidth: String(WIDTH) }) as TitledPage[];
    files.forEach((page) => {
      const info = page.imageinfo?.[0];
      if (titled && !words(page.title ?? "").some((w) => wanted.has(w))) return;
      if (info?.mime?.startsWith("image/")) add(info.thumburl ?? info.url);
    });
  };
  const terms = subject.split(/\s+/);
  const tries = [...new Set([terms.join(" "), terms.slice(0, 3).join(" "), terms.slice(0, 2).join(" ")])];
  if (figure) {
    // Drawings first (Commons renders an SVG to a PNG thumbnail): a search for
    // a concept's figure should not open on a painting that shares a word.
    for (const [index, t] of tries.entries()) {
      if (images.length >= 2) break;
      await commons(`${t} filetype:drawing`, index > 0);
    }
  }
  // Wikipedia articles, but only ones whose title is about the query: a
  // search for a dish should not return a restaurant chain's storefront.
  const articles = (await query("en.wikipedia.org", { generator: "search", gsrsearch: subject, gsrlimit: "6", prop: "pageimages", piprop: "thumbnail", pithumbsize: String(WIDTH) })) as TitledPage[];
  articles.filter((page) => words(page.title ?? "").some((w) => wanted.has(w))).forEach((page) => add(page.thumbnail?.source));
  // Then Commons files, dropping trailing words when a long description finds nothing.
  for (const [index, t] of tries.entries()) {
    if (images.length >= 3) break;
    await commons(figure ? `${t} ${q.match(FIGURE)?.[0] ?? "diagram"}` : `${t} filetype:bitmap`, figure && index > 0);
  }
  return images.slice(0, 4);
}
