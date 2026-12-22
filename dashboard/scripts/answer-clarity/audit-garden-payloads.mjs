// Replay complete Garden tool results against the outgoing Hermes middleware.
// No network or provider. Output only counts. Keep user data in memory.
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import path from "node:path";
import { getEncoding } from "js-tiktoken";
import { componentPath } from "../runtime-v2-paths.mjs";

const {values:v} = parseArgs({options:Object.fromEntries(
  ["db","state","user","since","until"].map(k=>[k,{type:"string"}]))});
const start = Date.parse(v.since)/1000, end = Date.parse(v.until)/1000;
if (!v.db || !v.state || !/^[1-9]\d*$/.test(v.user ?? "") || !(end > start) ||
    !v.since.endsWith("Z") || !v.until.endsWith("Z")) {
  throw Error("Provide --db <dashboard file> --state <Hermes file> --user <numeric id> and UTC --since and --until ending in Z");
}
const cwd = componentPath(fileURLToPath(new URL("../../../",import.meta.url)),"hermes-agent");
const python = path.join(cwd,".venv",process.platform==="win32" ? "Scripts/python.exe" : "bin/python");
const projection = [
  "import sys,json,runpy",
  "dedup=runpy.run_path('plugins/breadboard/history_context.py')['deduplicate_history']",
  "x=json.load(sys.stdin)",
  "y=(dedup(x) or {'request':x})['request']",
  "if (dedup(y) or {'request':y})['request']!=y: raise ValueError('Non-idempotent projection')",
  "print(json.dumps(y))",
].join("\n");
const enc = getEncoding("o200k_base");
const totals = {};
function compare(messages) {
  const {messages:after} = JSON.parse(execFileSync(python,["-B","-X","utf8","-c",projection],{
    cwd,input:JSON.stringify({messages}),encoding:"utf8",maxBuffer:24_000_000,windowsHide:true,
  }));
  if (after.length!==messages.length) throw Error("Lost a tool result");
  for (const [i,m] of messages.entries()) {
    const p = after[i];
    if (p.name!==m.name || p.tool_call_id!==m.tool_call_id) throw Error("Mismatched call ID");
    const stat = totals[m.name] ??= { records:0, changed:0, before:0, after:0 };
    stat.records++;
    stat.changed += Number(m.content!==p.content);
    stat.before += enc.encode(m.content,[],[]).length;
    stat.after += enc.encode(p.content,[],[]).length;
    if (m.content===p.content) continue;
    const original = JSON.parse(m.content), projected = JSON.parse(p.content);
    if (m.name==="garden_get_source_figure") {
      if (projected.captionsInMarkdown) {
        delete projected.captionsInMarkdown;
        for (const f of projected.figures) {
          if ("caption" in f || !f.markdown?.startsWith("![") || !f.markdown.endsWith("](<"+f.imagePath+">)")) continue;
          f.caption=f.markdown.slice(2,-(f.imagePath.length+5));
          stat.recoveredCaptions=(stat.recoveredCaptions??0)+1;
        }
      }
      if (!isDeepStrictEqual(original,projected)) throw Error("Figure reconstruction failed");
    } else if (m.name==="garden_search") {
      if (original.context!==projected.context || original.chunks?.length!==projected.chunks?.length)
        throw Error("Lost search context");
      for (const [i,hit] of (original.chunks??[]).entries()) {
        const kept=projected.chunks[i];
        if (hit.relPath!==kept.relPath || hit.gardenId!==kept.gardenId || hit.href!==kept.href ||
            (hit.content!==kept.content && !(kept.contentRef==="Retrieved evidence "+(i+1) && projected.context?.includes(hit.content))))
          throw Error("Lost a search passage or address");
      }
    } else {
      for (const field of ["content","relPath","href","error","offset","nextOffset","next","revisionBodyReadId"]) {
        if (!isDeepStrictEqual(original[field],projected[field])) throw Error("Page content, location or receipt changed");
      }
    }
  }
}

const db = new DatabaseSync(v.db,{readOnly:true}), state = new DatabaseSync(v.state,{readOnly:true});
try {
  const sessions = new Set(db.prepare("SELECT hermes_session_id AS s FROM hermes_runtime_sessions WHERE user_id=? AND hermes_session_id IS NOT NULL")
    .all(Number(v.user)).map(r=>r.s));
  const rows = state.prepare(`SELECT id,session_id s,tool_name name,tool_call_id AS call,content
    FROM messages WHERE role='tool' AND timestamp>=? AND timestamp<?
    AND tool_name IN ('garden_get_source_excerpt','garden_get_page','garden_search','garden_get_source_figure')
    ORDER BY id`);
  let messages=[], size=0;
  const seen=new Set();
  for (const row of rows.iterate(start,end)) {
    if (!sessions.has(row.s) || !row.content?.startsWith("{") || row.content.length>256_000) continue;
    const key=JSON.stringify([row.s,row.call||row.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    messages.push({role:"tool",name:row.name,tool_call_id:"f"+row.id,content:row.content});
    size+=row.content.length;
    if (size>=1_200_000) { compare(messages); messages=[]; size=0; }
  }
  if (messages.length) compare(messages);
} finally { state.close(); db.close(); }
console.log(JSON.stringify(totals,null,2));
