import type { Item } from "../types";
import { readSheets, type Sheet as SourceSheet } from "./garden-sheet-reader.ts";

export type Sheet = { title:string; rows:string[][]; notes?:string; source?:SourceSheet };

export function isGardenWorkbook(item:Item) {
  return item.kind==="note" && !item.notesOnly &&
    (/^(xlsx?|xlsm|ods)$/i.test(item.icon ?? "") ||
      (/(?:^|\/)sources\//i.test(item.path) && /\.(xlsx?|xlsm|ods)(?:\.md)?$/i.test(item.title || item.name)));
}

// Garden imports retain a source document with several tables. The downloadable
// XLSX and ODS files served by the Office reader have a separate format below.
export function gardenWorkbook(item:Item,body:string,original=body):Sheet[]|undefined {
  if(item.kind!=="note" || item.notesOnly)return;
  if(!isGardenWorkbook(item)){
    const meta=/^\uFEFF?---\r?\n([\s\S]+?)\r?\n---(?:\r?\n|$)/.exec(original.slice(0,65536))?.[1];
    if(!meta || !/(?:^|\/)sources\//i.test(item.path) ||
      !/^source_file:\s*[^\r\n]+\.(?:xlsx?|xlsm|ods)["']?\s*$/im.test(meta))return;
  }
  const tables=readSheets(body);
  if(!tables.length)return;
  return tables.map(source=>({
    title:source.name,source,
    rows:source.header.some(Boolean)?[source.header,...source.rows]:source.rows,
  }));
}

// Modify a single retained row, preserving the surrounding document, other
// sheets and line endings. The request also checks the desktop base revision.
export function updateCell(body:string,sheet:Sheet,row:number,col:number,value:string) {
  const source=sheet.source;
  const before=sheet.rows[row];
  if(!source || !before || !Number.isInteger(col) || col<0 || col>=sheet.rows.reduce((n,r)=>Math.max(n,r.length),0))
    throw Error("Reopen the worksheet to edit this cell.");
  if(/[\r\n\0]/.test(value))throw Error("Use a single line for this cell.");
  const offset=source.header.length===0?row:source.header.some(Boolean)?(row===0?0:row+1):row+2;
  const lines=body.split("\n"),at=source.start+offset;
  if(at>=source.end || !lines[at]?.trim().startsWith("|"))throw Error("Reopen the worksheet to edit this cell.");
  const cells=before.slice();
  while(cells.length<=col)cells.push("");
  cells[col]=value.trim();
  const line="| "+cells.map(v=>v.replaceAll("|","\\|")).join(" | ")+" |";
  lines[at]=line+(lines[at].endsWith("\r")?"\r":"");
  const next=lines.join("\n");
  const check=readSheets(next).find(s=>s.start===source.start);
  const parsed=check && (check.header.some(Boolean)?[check.header,...check.rows]:check.rows);
  if(!parsed || parsed.length!==sheet.rows.length || parsed[row]?.length!==cells.length ||
    cells.some((v,i)=>parsed[row][i]!==v))throw Error("This value changes the table structure. Choose a different value.");
  return next;
}

// A retained table has no original workbook to export. Share the active tab
// as UTF-8 CSV, leaving formula-like text inert when another app opens it.
export function sheetCsv(sheet:Sheet) {
  return "\ufeff"+sheet.rows.map(row=>row.map(raw=>{
    const value=/^\s*[=+@-]/.test(raw) && !/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?%?$/i.test(raw)?"'"+raw:raw;
    return '"'+value.replaceAll('"','""')+'"';
  }).join(",")).join("\r\n")+"\r\n";
}
export function columnName(index:number) {
  let text="";
  for(let n=index+1;n>0;n=Math.floor((n-1)/26))text=String.fromCharCode(65+(n-1)%26)+text;
  return text;
}

// Keep embedded newlines, doubled quotes and trailing empty cells in exports
// from Excel and Numbers. The server has already bounded the text preview.
export function tableRows(source:string,delimiter:string):string[][] {
  const text=source.replace(/^\uFEFF/,"");
  const rows:string[][]=[];
  let row:string[]=[],cell="",quoted=false;
  const finish=()=>{row.push(cell);rows.push(row);row=[];cell="";};
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){
      if(quoted && text[i+1]==='"'){cell+='"';i++;}
      else if(quoted || !cell)quoted=!quoted;
      else cell+=c;
    }else if(quoted)cell+=c;
    else if(c===delimiter){row.push(cell);cell="";}
    else if(c==="\n" || c==="\r"){
      finish();
      if(c==="\r" && text[i+1]==="\n")i++;
    }else cell+=c;
  }
  if(row.length || cell || (text && !/[\r\n]$/.test(text)))finish();
  return rows;
}
export function workbook(text:string,type:string,name:string):Sheet[] {
  if(type==="table"){
    const first=text.split(/\r?\n/,1)[0];
    const delimiter=/\.tsv$/i.test(name)?"\t":!first.includes(",") && first.includes(";")?";":",";
    return [{title:name,rows:tableRows(text,delimiter)}];
  }
  const sheets:Sheet[]=[];
  for(const section of text.split(/(?=^## (?:Sheet:|Formulas\b))/m)){
    const [header,...lines]=section.trim().split(/\r?\n/);
    if(/^## Formulas/.test(header)){sheets.push({title:"Formulas",rows:[],notes:lines.join("\n")});continue;}
    if(!header.startsWith("## Sheet:"))continue;
    const title=header.replace(/^## Sheet:\s*/,"");
    const rows=lines.filter(line=>line.startsWith("|") && !/^\|(?:\s*:?-+:?\s*\|)+$/.test(line))
      .map(line=>line.trim().slice(1,-1).replace(/\\\|/g,"\u0000").split("|").map(v=>v.trim().replace(/\u0000/g,"|").replace(/<br\s*\/?>/gi,"\n")));
    const notes=lines.filter(line=>!line.startsWith("|")).join("\n").trim();
    sheets.push({title,rows,notes});
  }
  return sheets.length?sheets:[{title:name,rows:[],notes:text}];
}
export function slides(text:string){
  const slides=text.split(/(?=^## Slide \d+\b)/m).filter(section=>/^## Slide \d+\b/.test(section))
    .map(section=>section.trim().replace(/^## Slide \d+:?[ \t]*([^\n]*)/,(all,title:string)=>title?"## "+title:all));
  return slides.length?slides:[text];
}
