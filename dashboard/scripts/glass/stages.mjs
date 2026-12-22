// This function runs inside the isolated glass fixture, after timing,
// screenshots and wake checks. It is serialized by Playwright/Electron.
// Submission wall time is distinct from CPU time and from GPU timer results.
export async function measureGlassStages(ms) {
  const wallpaper = document.querySelector("[data-ambient-canvas]");
  const gl = wallpaper.getContext("webgl2");
  const stages = {};
  const restore = [];
  const timers = new Map();
  const queries = [];
  const count = key => stages[key] ??= { calls: 0, submitMs: 0, gpuSamples: 0, gpuMs: 0 };
  function wrap(target, method, label, gpu = false) {
    const original = target[method];
    const own = Object.hasOwn(target, method);
    restore.push(() => {
      if (own) target[method] = original;
      else delete target[method];
    });
    target[method] = function (...args) {
      const row = count(typeof label === "function" ? label(this, args) : label);
      row.calls++;
      let timer;
      // Sample only a few calls per frame. Never wait for the GPU inline.
      if (gpu && row.calls % 5 === 1 && queries.length < 512) {
        if (!timers.has(this)) {
          const ext = this.getExtension("EXT_disjoint_timer_query_webgl2");
          if (ext) this.getParameter(ext.GPU_DISJOINT_EXT);
          timers.set(this, ext);
        }
        const ext = timers.get(this);
        if (ext && !this.getQuery(ext.TIME_ELAPSED_EXT, this.CURRENT_QUERY)) {
          const query = this.createQuery();
          if (query) {
            timer = ext.TIME_ELAPSED_EXT;
            this.beginQuery(timer, query);
            queries.push({ context: this, row, query });
          }
        }
      }
      const start = performance.now();
      try {
        return original.apply(this, args);
      } finally {
        row.submitMs += performance.now() - start;
        if (timer) this.endQuery(timer);
      }
    };
  }
  let display = true;
  // prepare() already captures bound methods on the wallpaper context.
  wrap(gl, "bindFramebuffer", (context, [target, frame]) => {
    if (target === context.FRAMEBUFFER || target === context.DRAW_FRAMEBUFFER) display = frame === null;
    return "framebuffer";
  });
  wrap(gl, "drawArrays", () => display ? "wallpaper" : "lightField", true);
  wrap(WebGL2RenderingContext.prototype, "drawArrays", "lenses", true);
  wrap(WebGL2RenderingContext.prototype, "texSubImage2D",
    (_context, args) => args.at(-1) === wallpaper ? "wallpaperUpload" : "otherUpload", true);
  wrap(WebGL2RenderingContext.prototype, "generateMipmap", "mipmaps", true);
  wrap(window, "getComputedStyle", "style");
  wrap(CSSStyleDeclaration.prototype, "getPropertyValue", "property");
  wrap(Element.prototype, "getBoundingClientRect", "geometry");
  for (const canvas of document.querySelectorAll("#probe > canvas, [data-garden-grid] canvas")) {
    wrap(canvas.getContext("2d"), "drawImage", "copies");
  }
  let motion;
  try {
    try { motion = await window.testMotion(ms, false); }
    finally { for (const undo of restore.reverse()) undo(); }
    const available = ({ context, query }) => context.getQueryParameter(query, context.QUERY_RESULT_AVAILABLE);
    for (let i = 0; i < 30 && !queries.every(available); i++) await new Promise(requestAnimationFrame);
    const invalid = new Set();
    for (const [context, ext] of timers) {
      if (context.isContextLost()) throw Error("Context lost during GPU diagnostic");
      if (ext && context.getParameter(ext.GPU_DISJOINT_EXT)) invalid.add(context);
    }
    for (const entry of queries) {
      const { context, query, row } = entry;
      if (invalid.has(context) || !available(entry)) continue;
      const duration = context.getQueryParameter(query, context.QUERY_RESULT);
      if (Number.isFinite(duration) && duration > 0) {
        row.gpuSamples++;
        row.gpuMs += duration / 1e6;
      }
    }
    return { motion, stages, gpuTimers: [...timers.values()].filter(Boolean).length,
      disjointContexts: invalid.size, queries: queries.length };
  } finally {
    for (const { context, query } of queries) context.deleteQuery(query);
  }
}
