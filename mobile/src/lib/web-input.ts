import { typedWebAddress } from "./browser-address";
import { SEARCH_ENGINES, type SearchEngine } from "./browser-search";
import { webTarget } from "./web-target";

export type Entry = {url:string; query?:never} | {query:string;url?:never};

// A private or invalid address must never become a public search by accident.
// Terminal, the in-app address field and Safari results use the same policy.
export function resolveWebInput(raw:string):Entry | undefined {
  const query=raw.trim();
  if(!query || /[\u0000-\u001f]/.test(query))return;
  const address=typedWebAddress(query);
  if(address!==undefined){
    const url=webTarget(address);
    return url ? {url} : undefined;
  }
  if(query.length>500 || /^(?:#(?:link|token)=|localhost[:/]|(?:\d+\.){3}\d+|[~.]?\/)/i.test(query) ||
    /(?:^|\s)(?:file:|[a-z]:[\\/]|\\\\)|(?:#|[?&])(?:link|token|pairingUrl|access_token|id_token|signature|password|api_key)=/i.test(query)) return;
  return {query};
}

export function siteName(address:string) {
  return new URL(address).hostname.replace(/^www\./,"");
}

// On a search result, let users refine what they typed. Ordinary pages, even
// ones with a ?q= parameter, must still expose their full address for editing.
export function editableAddress(address:string,engine:SearchEngine) {
  const url=new URL(address);
  const provider=new URL(SEARCH_ENGINES[engine].url);
  if(url.origin!==provider.origin || url.pathname!==provider.pathname)return address;
  const field=provider.search.slice(1,-1);
  const query=url.searchParams.get(field);
  return query && resolveWebInput(query)?.query===query ? query : address;
}

export type SearchResult={title:string;url:string;description:string};
export function resultSource({url,title}:Pick<SearchResult,"url"|"title">) {
  const host=siteName(url);
  const labels=host.split(".");
  const base=labels.at(-3) && /^(?:co|ac|gov|org|com|edu|net)$/.test(labels.at(-2)!) ? labels.at(-3)! : labels.at(-2)!;
  const parts=title.split(/\s+[|–—-]\s+/);
  const simplify=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]/g,"");
  const suffix=parts.length>1 && simplify(parts.at(-1)!)===simplify(base)?parts.pop():undefined;
  const publisher=suffix || (base.length<4 ? base.toUpperCase() : base[0].toUpperCase()+base.slice(1));
  return {publisher,host,headline:suffix ? parts.join(" – ") : title};
}

export function searchSnippet(text:string) {
  // Emphasis tags stripped from search terms can leave spaces before stops.
  return text.replace(/\s+([,.!?;:])/g,"$1").replace(/\s+['’]s\b/gi,"’s").replace(/\s+/g," ").trim();
}
