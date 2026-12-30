import type { Item } from "../types";
import { webSource } from "./web-target.ts";

// A phone may update while its original companion is still paired. Only
// follow a legacy source link if the garden already lists that exact asset.
export function legacySource(item:Item, text:string, slug:string) {
  if(item.kind!=="note" || item.notesOnly || !/(^|\/)sources\/.+\.md$/i.test(item.path))return;
  const header=/^\uFEFF?---\r?\n([\s\S]+?)\r?\n---(?:\r?\n|$)/.exec(text.slice(0,65536))?.[1];
  if(!header)return;
  const fields:Record<string,string>=Object.create(null);
  for(const line of header.split(/\r?\n/)){
    const match=/^([a-zA-Z_]+):\s*(.{1,4096})$/.exec(line);
    if(!match)continue;
    const value=match[2].trim();
    try{const decoded=JSON.parse(value);if(typeof decoded==="string")fields[match[1]]=decoded;}
    catch{fields[match[1]]=value.replace(/^'|'$/g,"").replaceAll("''","'");}
  }
  if(fields.knowledge_type!=="source-document" && fields.breadboardType!=="source_document")return;
  const note={...item,notesOnly:true};
  const title=fields.title?.split(/[\\/]/).pop();
  const url=webSource(fields.original_url || fields.source_file);
  const ids:string[]=[];
  if(/^[\w-]{1,200}$/.test(fields.garden_file_id || ""))ids.push("file:"+fields.garden_file_id);
  for(const link of [fields.source_pdf,fields.searchable_pdf,fields.source_media,fields.source_document,
    fields.source_presentation,fields.source_spreadsheet]){
    if(!link)continue;
    let path;
    try{path=decodeURIComponent(link);}catch{continue;}
    const prefix="/"+slug+"/";
    if(!path.startsWith(prefix) || !path.includes("/assets/") || path.includes("\\") || /\/\./.test(path))continue;
    ids.push("asset:"+path.slice(prefix.length));
  }
  return (items:Item[]):Item|undefined=>{
    for(const id of ids){
      const asset=items.find(row=>row.id===id && (row.kind==="asset" || row.kind==="file"));
      if(asset)return {...asset,title,sourceNote:note};
    }
    if(url)return {...note,webUrl:url,title};
    if(fields.source_media?.startsWith("origin:"))return {...note,needsSharingUpdate:true,title};
  };
}
