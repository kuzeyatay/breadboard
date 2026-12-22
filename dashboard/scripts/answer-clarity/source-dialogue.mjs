// Isolated tool-choice experiment. Tools read invented in-memory course
// notes. The model cannot select files or URLs.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { getEncoding } from "js-tiktoken";
import { chatFixture } from "../request-size/chat-fixture.mjs";
import { componentPath } from "../runtime-v2-paths.mjs";
import { convertedSourceExcerpt, gardenPageExcerpt, parseGardenReadNode } from "../../src/lib/hermes/garden-reader.ts";
import { replyDepthPolicy } from "../../src/lib/hermes/explanation-turn.ts";
import { dialogueFixture } from "./dialogue-fixture.mjs";

const table = [
  ["1", ["3", "Umber", "tests frame spacing"], ["8", "Indigo", "checks alignment"]],
  ["4", ["2", "Indigo", "checks alignment"], ["6", "Sienna", "detects missing labels"]],
  ["5", ["1", "Ochre", "times the feed"], ["9", "Jade", "sorts the boxes"]],
];
const content = new Map(table.map(([lecture,...entries]) => {
  const slug = "workshop-" + lecture;
  const entry = { slug, folder:"sources", relPath:"sources/" + slug + ".md" };
  const body = [
    "---", "title: Workshop lecture " + lecture, "source_pdf: slides.pdf", "---",
    "## Summary", "Machine operations. An older course also discussed Violet.",
    "## Source material", "> [!note] Document content to review",
    ...Array.from({ length:95 }, (_,i) => "> - Review item " + i + ". Low contrast text. Check the original slide before drawing conclusions about its visibility."),
    "",
    ...Array.from({ length:9 }, (_,i) => {
      const item = entries.find(([n]) => Number(n) === i + 1);
      return "## Page " + (i+1) + "\n" + (item ? "The " + item[1] + " module " + item[2] + "." : "Adjustment exercise, part " + (i+1) + ".");
    }),
    "## AnyDoc cross-check", "## Page 1", "The Violet module was removed from this course.",
  ].join("\n");
  return [slug, parseGardenReadNode(entry,body)];
}));

// Same subject and same question. In one document the text includes all
// observations, in the other the chart is essential. The figure tool
// supplies pre-transcribed chart labels. This probes tool choice, not OCR.
const chart = "Before: 12 returns / 100 deliveries. After: 16 returns / 200 deliveries.";
const figureLabels = new Map([
  [2,"Diagram: the label printer feeds the scale. The parcel moves to the loading bay."],
  [3,chart],
  [5,"Photo: the blue dispatch desk with a roll of blank labels."],
]);
function workshopNote(textIncludesResults) {
  const slug="dispatch";
  const pages = [
    "Question: how did the return rate change after the dispatch desk introduced a label check? We compare one week before the change with one week after.",
    "The check was introduced between printing the label and weighing the parcel. ![Layout](layout.png)",
    "Weekly counts. "+(textIncludesResults ? chart : "The labels on the plotted bars give the counts and totals.")+" ![Counts](counts.png)",
    "Measure the share of deliveries returned. Order volume varies by week. No control group was available.",
    "Appendix. ![The desk on opening day](photo.png)",
  ];
  return parseGardenReadNode({slug,folder:"sources",relPath:"sources/dispatch.md"},
    ["---\ntitle: Dispatch study\nsource_pdf: dispatch.pdf\n---","## Source material",
      ...pages.map((p,i)=>"## Page "+(i+1)+"\n"+p)].join("\n\n"));
}

export function sourceRead(name, args, range, overview) {
  if (typeof args?.slug !== "string" || (args.gardenId && args.gardenId !== "workshop")) {
    return { error:"Only the provided lecture notes can be read." };
  }
  const slug = args.slug.replace(/^sources\//,"").replace(/\.md$/,"");
  if (overview && slug==="dispatch" && name==="garden_get_source_figure") {
    const visibleText = figureLabels.get(args.pdfPage);
    return visibleText ? {pdfPage:args.pdfPage,visibleText} : {error:"Request a figure by pdfPage."};
  }
  if (!["garden_get_source_excerpt","garden_get_page"].includes(name)) return {error:"Unsupported reader."};
  const node = overview ? slug==="dispatch" && workshopNote(overview!=="visual") : content.get(slug);
  if (!node) return { error:"Unknown course or lecture." };
  const reading = range && name === "garden_get_source_excerpt" && convertedSourceExcerpt(node,args);
  return {
    title:node.title, relPath:node.relPath, href:"/garden/workshop?note=sources%2F" + node.slug,
    ...(reading || gardenPageExcerpt(node,args)),
  };
}

function definitions(range, figures) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const cwd = componentPath(root,"hermes-agent");
  const script = fileURLToPath(new URL("../request-size/hermes_tools.py",import.meta.url));
  const python = path.join(cwd,".venv",process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const names = ["garden_get_page","garden_get_source_excerpt"];
  if (figures) names.push("garden_get_source_figure");
  const home = mkdtempSync(path.join(tmpdir(),"source-dialogue-"));
  let result;
  try {
    result = execFileSync(python,[script],{
      cwd,encoding:"utf8",windowsHide:true,timeout:120_000,maxBuffer:2_000_000,
      input:JSON.stringify({toolsets:["breadboard"],alwaysVisible:names}),
      env:{...process.env,HERMES_HOME:home,PYTHONPATH:cwd,PYTHONUTF8:"1"},
    });
  } finally {
    rmSync(home,{recursive:true,force:true});
  }
  const tools = JSON.parse(result.slice(result.indexOf("{"))).visibleTools.filter(t=>names.includes(t.function.name));
  const reader = tools.find(t=>t.function.name === names[1])?.function;
  const props = reader?.parameters?.properties;
  if (tools.length !== names.length || !props?.view?.enum.includes("markdown") || !props.pdfPage || !props.throughPage) {
    throw new Error("Missing registered range schema.");
  }
  if (!range) {
    reader.description = "Fetch an authorized source-document excerpt for grounded citation.";
    for (const key of ["view","pdfPage","throughPage"]) delete props[key];
  }
  return tools;
}

const questions = {
  inventory:"Please list every module in these three lectures by lecture and PDF page, including repeats. What does each one do? Use only the lecture text.",
  range:"Which modules do I encounter if I study pages 2 through 6 of lecture 4, including both endpoints? Give their roles and page numbers.",
  transfer:"I remember a module from lecture 1 comes back in lecture 4. Which one, what are we checking, and where exactly in both lectures? Give both PDF pages.",
};
const overviewQuestions = {
  text:"What's the gist of this PDF? What actually changed?",
  visual:"What's the gist of this PDF? What actually changed?",
  explicit:"What does the diagram on page 2 show? Where is the check?",
  narrow:"What was missing from this comparison according to page 4?",
  missing:"What colour was the van in the photo on page 5?",
};

if (import.meta.main) {
  const { values:f,positionals } = parseArgs({allowPositionals:true,options:{
    ...Object.fromEntries(["url","out","model","effort"].map(k=>[k,{type:"string"}])),
    raw:{type:"boolean"}, overview:{type:"boolean"}, control:{type:"boolean"},
  }});
  const suite = f.overview ? overviewQuestions : questions;
  const ids = positionals.length ? positionals : Object.keys(suite);
  if ((f.overview && f.raw) || (f.control && !f.overview)
    || ids.some(id=>!Object.hasOwn(suite,id)) || new Set(ids).size!==ids.length ||
    (f.url && (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(f.url) || !f.out || !f.model || !f.effort)))
    throw new Error("Use a loopback ChatMock /v1 URL, output, model, effort and valid unique case names.");
  const {system,compact} = await dialogueFixture();
  const {sourceReadingPolicy} = await import("../../src/lib/hermes/system-prompts.ts");
  const tools = definitions(!f.raw,f.overview);
  const enc = getEncoding("o200k_base");
  const report = { model:f.model, effort:f.effort, view:f.overview ? (f.control?"control":"overview") : f.raw ? "raw" : "range", results:{} };
  if (f.url) writeFileSync(f.out,JSON.stringify(report),{flag:"wx"});
  for (const id of ids) {
    const q = suite[id];
    const item = f.overview ? id : undefined;
    const turn = chatFixture(system,q,()=>[
      ...(f.overview ? ["The reader is open to page 5 of Dispatch study, sources/dispatch.md, a five-page PDF in the workshop Garden. The figure reader returns transcribed visible details by pdfPage."] :
        ["The active Garden workshop contains exactly these lecture files. Read the original text to verify coverage.",
        ...[...content.values()].map(n=>n.title + " " + n.relPath)]),
      f.raw || f.control ? "" : sourceReadingPolicy(q),
      f.control && q===overviewQuestions.text ? "" : replyDepthPolicy(q,[],true),
    ].filter(Boolean).join("\n"));
    const messages = [{role:"system",content:turn.system+"\n\n"+compact},{role:"user",content:turn.content}];
    if (!f.url) { console.log(id,tools.length,"registered schemas, dry run"); continue; }
    const stat = { rounds:0, reads:0, converted:0, figures:[], resultTokens:0, input:0, cached:0, answer:"" };
    const start = performance.now();
    while (stat.rounds < 9 && stat.reads < 20) {
      const response = await fetch(f.url+"/chat/completions",{
        method:"POST",headers:{Authorization:"Bearer local","Content-Type":"application/json"},
        redirect:"error",signal:AbortSignal.timeout(240000),
        body:JSON.stringify({model:f.model,reasoning_effort:f.effort,store:false,stream:false,messages,tools,tool_choice:"auto"}),
      });
      if (!response.ok) throw new Error("HTTP "+response.status);
      const {choices,usage} = await response.json();
      const reply = choices[0].message;
      stat.input += usage?.prompt_tokens ?? 0;
      stat.cached += usage?.prompt_tokens_details?.cached_tokens ?? 0;
      stat.rounds++;
      if (!reply.tool_calls?.length) { stat.answer=reply.content??""; break; }
      messages.push({ role:"assistant", content:reply.content, tool_calls:reply.tool_calls });
      for (const {id:callId,function:fn} of reply.tool_calls) {
        if (++stat.reads > 20) break;
        const args = JSON.parse(fn.arguments);
        const result = sourceRead(fn.name,args,!f.raw,item);
        if (fn.name==="garden_get_source_figure") stat.figures.push(args.pdfPage??null);
        const text = JSON.stringify(result);
        stat.resultTokens += enc.encode(text).length;
        if (result.coverage) stat.converted++;
        messages.push({role:"tool",tool_call_id:callId,content:text});
      }
    }
    stat.ms = Math.round(performance.now()-start);
    report.results[id] = stat;
    writeFileSync(f.out,JSON.stringify(report,null,2));
    console.log(id,stat.rounds,stat.reads,stat.converted,stat.resultTokens,stat.ms,stat.answer ? "answered" : "limit");
  }
}
