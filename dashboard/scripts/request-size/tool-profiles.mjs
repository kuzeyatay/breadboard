import {readFileSync} from 'node:fs';

// Read the two shipped templates, never a live user's config. Both keep the
// toolkits installed. The different lists affect which schemas are sent on
// each request versus reached through tool_search.
export function visibleTools(desktop=false) {
  const file = desktop ? '../../../native/runtime-core/src/service_environment.rs' : '../../../scripts/start-hermes.mjs';
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  const sets = [];
  let pins;
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*\/\//.test(line)) continue;
    const text = /^\s*"([^"]*)",?\s*$/.exec(line)?.[1]?.replace(/\\n$/, '');
    if (text==='    always_visible:') {
      pins = [];
      sets.push(pins);
    } else if (pins) {
      const name = /^      - ([a-z0-9_]+)$/.exec(text??'')?.[1];
      if (name) pins.push(name);
      else pins = undefined;
    }
  }
  if (!sets.length || !sets[0].includes('artifact_import') ||
      sets.some(list=>list.join('|')!==sets[0].join('|') || new Set(list).size!==list.length)) {
    throw new Error('Check the generated tool_search lists in '+file);
  }
  return sets[0];
}
