import { getDocument, GlobalWorkerOptions, TextLayer, PDFDataRangeTransport } from "pdfjs-dist/legacy/build/pdf.mjs";
const params = new URLSearchParams(location.hash.slice(1));
const ticket = params.get("ticket");
const embedded = !!window.BreadboardOffline;
if (!embedded) {
  history.replaceState(null, "", location.pathname);
  GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
}
const el = id => document.getElementById(id);
let pdf, rendering, version = 0, page = Number(params.get("page")) || 1, zoom = 1;
const canvas = el("pdf"), scroll = el("scroller"), field = el("page");
let textLayer, selected = false, selectionTimer;
document.addEventListener("selectionchange", () => {
  clearTimeout(selectionTimer);
  const range = window.getSelection();
  const layer = el("text");
  if (!range?.rangeCount || range.isCollapsed || !layer.contains(range.anchorNode) || !layer.contains(range.focusNode)) {
    if (selected) selectionTimer = setTimeout(() => {selected=false;tell({type:"selection",text:"",page});},450);
    return;
  }
  const start = range.getRangeAt(0);
  const before = start.cloneRange();
  before.selectNodeContents(layer);
  before.setEnd(start.startContainer,start.startOffset);
  selected = true;
  tell({type:"selection",text:range.toString().slice(0,4001),start:before.toString().length,page});
});
function tell(details) {
  if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(details));
  else if (window.parent !== window) window.parent.postMessage(details, location.origin);
}
function failed() {
  el("notice").textContent = "Couldn’t read this PDF. Reopen the file or download the original.";
  tell({ type: "failure" });
}
async function show(n, reset = true) {
  if (!pdf) return;
  const id = ++version;
  page = Math.max(1, Math.min(Math.floor(n) || 1, pdf.numPages));
  field.value = String(page);
  el("prev").disabled = page <= 1;
  el("next").disabled = page >= pdf.numPages;
  el("less").disabled = zoom <= 1;
  el("more").disabled = zoom >= 3;
  el("notice").textContent = "";
  rendering?.cancel();
  textLayer?.cancel();
  el("text").replaceChildren();
  if (selected) { selected = false; tell({type:"selection",text:"",page}); }
  try {
    const sheet = await pdf.getPage(page);
    if (id !== version) return;
    const original = sheet.getViewport({ scale: 1 });
    const width = Math.max(scroll.clientWidth - 16, 1) * zoom;
    const css = width / original.width;
    const dpr = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(8e6 / (width * css * original.height)));
    const viewport = sheet.getViewport({ scale: css * dpr });
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    canvas.style.width = width + "px";
    canvas.style.height = Math.round(viewport.height / dpr) + "px";
    if (reset) scroll.scrollTo(0, 0);
    rendering = sheet.render({ canvas, canvasContext: canvas.getContext("2d"), viewport });
    await rendering.promise;
    if (version === id) tell({ type: "page", page });
    if (version === id) {
      // Render text with the CSS viewport. Only the canvas uses device pixels.
      const layer = el("text");
      layer.style.setProperty("--total-scale-factor", String(css * (sheet.userUnit || 1)));
      textLayer = new TextLayer({container:layer,textContentSource:sheet.streamTextContent(),viewport:sheet.getViewport({scale:css})});
      try { await textLayer.render(); } catch { /* Image-only pages remain readable. */ }
    }
    sheet.cleanup();
  } catch (e) { if (version === id && e.name !== "RenderingCancelledException") failed(); }
}
async function start(options) {
  if (pdf) return;
  try {
    pdf = await getDocument({ ...options, useWasm: false, isEvalSupported: false, useSystemFonts: true,
      disableStream: true, disableAutoFetch: true, rangeChunkSize: 128 * 1024 }).promise;
    el("pages").textContent = "/ " + pdf.numPages;
    await show(page);
  } catch { failed(); }
}
el("next").onclick = () => show(page + 1);
el("prev").onclick = () => show(page - 1);
el("more").onclick = () => { zoom = Math.min(3, zoom + .5); show(page, false); };
el("less").onclick = () => { zoom = Math.max(1, zoom - .5); show(page, false); };
let swipe;
scroll.addEventListener("touchstart", event => {
  swipe=event.touches.length===1 && zoom===1 && !selected && event.touches[0].clientX>30
    ? event.touches[0] : undefined;
},{passive:true});
scroll.addEventListener("touchcancel",()=>{swipe=undefined;});
scroll.addEventListener("touchend",event=>{
  if(!swipe || !pdf || selected || zoom!==1 || event.touches.length)return;
  const dx=event.changedTouches[0].clientX-swipe.clientX,dy=event.changedTouches[0].clientY-swipe.clientY;
  swipe=undefined;
  if(Math.abs(dx)<70 || Math.abs(dx)<Math.abs(dy)*2 || window.visualViewport?.scale>1)return;
  if(dx<0 && page<pdf.numPages)show(page+1);
  if(dx>0 && page>1)show(page-1);
},{passive:true});
field.onchange = () => show(Number(field.value));
field.onkeydown = e => { if (e.key === "Enter") field.blur(); };
let timer;
window.onresize = () => { clearTimeout(timer); timer = setTimeout(() => show(page, false), 125); };
// The QR transport deliberately has no public file URL. PDF.js requests
// only the byte ranges needed by the current page from its paired parent.
let transport;
function ranges(size, first) {
  if (transport || pdf) return;
  page = first;
  transport = new PDFDataRangeTransport(size, new Uint8Array(0), true);
  transport.requestDataRange = (begin, end) => tell({ type: "range", begin, end });
  void start({ range: transport, length: size });
}
if (ticket && !embedded) {
  void start({ url: location.origin + "/v1/resource", httpHeaders: { Authorization: "Ticket " + ticket } });
} else if (embedded) {
  window.breadboardOpen = ranges;
  const blocks = new Map();
  window.breadboardRange = (begin, text, last) => {
    const parts = blocks.get(begin) ?? [];
    parts.push(text);
    if (!last) { blocks.set(begin, parts); return; }
    blocks.delete(begin);
    const raw = atob(parts.join(""));
    const data = new Uint8Array(raw.length);
    for(let i=0;i<raw.length;i++) data[i]=raw.charCodeAt(i);
    transport.onDataRange(begin, data);
  };
  const chunks = [];
  window.breadboardChunk = (chunk, finalPage) => {
    if (chunk) chunks.push(chunk);
    if (finalPage) {
      page = finalPage;
      const bytes = Uint8Array.from(atob(chunks.join("")), ch => ch.charCodeAt(0));
      chunks.length = 0;
      void start({ data: bytes });
    }
  };
  tell({ type: "ready" });
} else {
  window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.source !== window.parent) return;
    if (event.data?.type === "open") return ranges(event.data.size, event.data.page);
    if (event.data?.type === "range") return transport?.onDataRange(event.data.begin, new Uint8Array(event.data.bytes));
    if (event.data?.type !== "document") return;
    page = event.data.page;
    void start({ data: new Uint8Array(event.data.bytes) });
  });
  tell({ type: "ready" });
}
