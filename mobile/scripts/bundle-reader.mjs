import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const compiled = await build({
  absWorkingDir: root, bundle: true, minify: true, format: "iife", target: ["safari16", "chrome110"],
  legalComments: "inline", write: false, define: { "import.meta.url": "location.href" },
  stdin: { contents: 'import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.mjs"; globalThis.pdfjsWorker={WorkerMessageHandler}; globalThis.BreadboardOffline=true; require("./web/reader.js");', resolveDir: root },
});
const template = await readFile(new URL("../web/reader.html", import.meta.url), "utf8");
const html = template.replace('<script src="/reader.js"></script>', () =>
  '<script>' + compiled.outputFiles[0].text.replace(/<\/script/gi, "<\\/script") + '</script>');
await mkdir(new URL("../generated/", import.meta.url), { recursive: true });
await writeFile(new URL("../generated/pdf-reader.js", import.meta.url),
  "// Generated from web/reader.html and PDF.js for offline native use.\nmodule.exports=" + JSON.stringify(html) + ";\n");

const player=await build({
  absWorkingDir:root,bundle:true,minify:true,format:"iife",target:["safari16","chrome110"],
  write:false,entryPoints:["web/stream.ts"],
});
const viewer=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
  <style>body{margin:0;height:100vh;background:transparent;display:grid;place-items:center;color-scheme:dark}
  video{width:100vw;height:100vh;object-fit:contain;background:black}audio{width:92vw}</style></head>
  <body><script>${player.outputFiles[0].text.replace(/<\/script/gi,"<\\/script")}</script></body></html>`;
await writeFile(new URL("../generated/stream-player.js",import.meta.url),"module.exports="+JSON.stringify(viewer)+";\n");
