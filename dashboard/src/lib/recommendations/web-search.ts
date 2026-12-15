import { looksLikeBrowserAddress } from '../../app/browser/browser-recent-searches.ts';
import type { Recommendation, RecommendationEvidence } from './types.ts';

export const BROWSER_TITLE_SUFFIX = /\s+[-–—|]\s+(?:Google Chrome|Microsoft Edge|Mozilla Firefox|Brave|Safari|Vivaldi|Opera|Breadboard)$/iu;
export const SEARCH_TITLE_SUFFIX = /\s+[-–—|]\s+(?:Google Search|Bing)$/iu;

const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const filler = new Set((
  'a an the and or of for to from in on at by as with is are was were be do does did have has ' +
  'how what which where when why can could should would i me my you your it its this that ' +
  'search web page tab article site learn more about find guide overview information'
).split(' '));

function topics(text: string): Set<string> {
  const result = new Set<string>();
  for (const { segment, isWordLike } of words.segment(text.normalize('NFKC').toLowerCase())) {
    if (isWordLike && !filler.has(segment)) result.add(segment);
  }
  return result;
}

export function usefulWebSearch(card: Recommendation, sources: readonly RecommendationEvidence[], evidence: readonly RecommendationEvidence[]) {
  if (card.fallback || card.prompt.length > 200 || looksLikeBrowserAddress(card.prompt) ||
      !sources.length || sources.some(source => source.source !== 'recall')) return false;
  const query = [...topics(card.prompt.replace(BROWSER_TITLE_SUFFIX, '').replace(SEARCH_TITLE_SUFFIX, ''))];
  if (query.length < 2 || evidence.some(page => {
    const title = topics(page.title);
    return query.every(word => title.has(word));
  })) return false;

  // Both questions and keyword searches need a topic and a concrete detail
  // from the cited reading beyond what the tab already says.
  const titles = topics(sources.map(page => page.title).join(' '));
  const excerpts = sources.map(page => page.summary.replace(/^Recently viewed, not necessarily unfinished: /u, ''));
  const reading = topics(excerpts.join(' '));
  if (sources.length > 1) {
    // A comparison should actually use both readings. Without this check,
    // an unrelated extra citation can outrank the better single-page query.
    const readings = sources.map((page,index) => topics(page.title + ' ' + excerpts[index]));
    const shared = query.some(word => word.length >= 4 && readings.every(page => page.has(word)));
    if (!shared || !readings.every(page => query.some(word => page.has(word) &&
      readings.every(other => other === page || !other.has(word))))) return false;
  }
  return query.filter(word => titles.has(word) || reading.has(word)).length >= 2 &&
    query.some(word => reading.has(word) && !titles.has(word));
}
