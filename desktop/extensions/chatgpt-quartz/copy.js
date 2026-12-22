// Runs in ChatGPT's page world. No background process, storage or clipboard reads.
(() => {
  "use strict";

  // The popup also installs the content script on conversations opened before
  // the extension was loaded. Keep exactly one set of listeners per document.
  const key = Symbol.for("breadboard.chatgpt-quartz");
  const version = "1.2.2";
  if (window[key]?.version === version) return;
  window[key]?.dispose?.();
  const plotTools = window[Symbol.for("breadboard.quartz.plotTools")];

  const TURN = '[data-virtualized-turn], [data-turn-key], [data-testid^="conversation-turn-"], [data-turn="assistant"], article';
  const ASSISTANT = '[data-message-author-role="assistant"], [data-chatgpt-assistant-response], [data-dil-response]';
  const COPY = '[data-testid="copy-turn-action-button"], button[aria-label="Copy response" i], [data-markdown-copy] button[aria-label="Copy" i]';
  const CARD = '[data-dil-response] div:is([data-d-component="card"],[data-d-component="chart"],[data-d-component="plot"])';
  const VISUAL = 'iframe, canvas, svg, img, ' + CARD;
  const SKIP = 'button, [role="button"], [role="toolbar"], script, style, template, noscript, textarea, [hidden], .sr-only, [data-message-author-role="user"]';
  const MAX_EMBED_CHARS = 4_000_000;

  function base64(value) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
    let binary = "";
    for (let i = 0; i < bytes.length; i += 32768) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    }
    return btoa(binary);
  }

  // The DIL iframe URL points to a generic runner. The actual document belongs
  // to the component mounting it. Only inspect the frame's own ancestor chain.
  function frameSource(frame) {
    if (frame.srcdoc) return frame.srcdoc;
    if (/^data:text\/html[;,]/i.test(frame.src)) {
      const comma = frame.src.indexOf(",");
      const payload = decodeURIComponent(frame.src.slice(comma + 1));
      return /;base64$/i.test(frame.src.slice(0, comma))
        ? new TextDecoder().decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0)))
        : payload;
    }
    for (let node = frame; node; node = node.parentElement) {
      const key = Object.keys(node).find(name => name.startsWith("__reactFiber$"));
      let fiber = key && node[key];
      for (let depth = 0; fiber && depth < 32; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (!props) continue;
        for (const html of [props.embeddedHtml, props.fragment, props.fragmentData?.contents, props.contents]) {
          if (typeof html === "string" && /<(?:style|svg|canvas|script|html|div)\b/i.test(html)) return html;
        }
      }
      if (key || node.matches(ASSISTANT + ", " + TURN)) break;
    }
    return "";
  }

  // Large answers can contain dozens of copies of the widget runtime. Compress
  // each independently so a single copied section is still self-contained.
  function embedUrl(html) {
    const d3 = /<script\b[^>]*\bsrc=["']https:\/\/cdn\.jsdelivr\.net\/npm\/d3@7(?:\.\d+){0,2}\/dist\/d3(?:\.min)?\.js["'][^>]*>\s*<\/script>/gi;
    html = html.replace(d3, () => "<script>" + plotTools.d3 + "</script>");
    const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
    const head = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + csp +
      '"><meta name="referrer" content="no-referrer">';
    const doc = head + '<style>body{margin:0;font:15px system-ui,sans-serif}</style>' + html;
    if (doc.length < 32000) return "data:text/html;base64," + base64(doc);
    const compressed = base64(plotTools.gzip(new TextEncoder().encode(doc)));
    if (compressed.length + 1024 >= doc.length) return "data:text/html;base64," + base64(doc);
    // The compressed payload is already safe in a data URL. Encode only
    // the loader markup to avoid a second layer of base64 in large notes.
    const start = head + '<script>(async()=>{const bytes=Uint8Array.from(atob("';
    const end = '"),c=>c.charCodeAt(0));const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));' +
      'const html=await new Response(stream).text();document.open();document.write(html);document.close()})()</script>';
    return "data:text/html;charset=utf-8," + encodeURIComponent(start) + compressed + encodeURIComponent(end);
  }

  function interactive(frame) {
    // Keep untrusted markup out of the parent document and out of Markdown
    // transformations. Never grant the embedded document same-origin access.
    const html = frameSource(frame);
    if (!html || html.length > 2_000_000) return null;
    const url = embedUrl(html);
    const height = Math.min(1600, Math.max(240, Math.ceil(frame.getBoundingClientRect().height) || 520));
    const title = (frame.title || "ChatGPT visualization").replace(/[&"<>]/g, c => "&#" + c.charCodeAt(0) + ";");
    return '<iframe title="' + title + '" sandbox="allow-scripts" referrerpolicy="no-referrer" ' +
      'width="100%" height="' + height + '" style="display:block;border:0" src="' + url + '"></iframe>';
  }

  function isVisual(el) {
    if (el.closest(SKIP + ', [aria-hidden="true"], pre, code, .katex, svg svg')) return false;
    if (el.matches(CARD)) return !el.querySelector("iframe") && el.getBoundingClientRect().height > 0;
    if (el.localName === "iframe") {
      // The current ChatGPT app creates an about:blank wrapper and mounts
      // the actual chart in a second sandbox inside it. The outer title is
      // chosen by the author. Identify it by the owning component's HTML.
      if ((!el.src || el.src === "about:blank") && el.closest("[data-response-body], [data-message-author-role=assistant]")) {
        return !!frameSource(el);
      }
      return !!el.srcdoc || /^data:text\/html[;,]/i.test(el.src) ||
        /^https:\/\/cdn\.platform\.openai\.com\/deployments\/dil\//i.test(el.src) ||
        /visuali[sz]ation|interactive (?:chart|diagram)|app-block-/i.test(el.title + " " + el.name);
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 96 && rect.height >= 48;
  }

  // Native ChatGPT cards are React trees. Keep the currently displayed diagram,
  // labels, values and legend together as an inert, scalable image. No page JS,
  // React state, session URLs or remote stylesheets belong in a saved note.
  function cardSnapshot(card) {
    const bounds = card.getBoundingClientRect();
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", Math.ceil(bounds.width));
    svg.setAttribute("height", Math.ceil(bounds.height));
    svg.setAttribute("viewBox", [0, 0, bounds.width, bounds.height].join(" "));
    function add(tag, attrs) {
      const element = document.createElementNS(svg.namespaceURI, tag);
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
      svg.append(element);
      return element;
    }
    const visible = color => color !== "rgba(0, 0, 0, 0)" && color !== "transparent";
    const range = document.createRange();
    if (!visible(getComputedStyle(card).backgroundColor)) {
      const dark = document.documentElement.classList.contains("dark") || card.closest('[data-theme="dark"]');
      add("rect", { width: bounds.width, height: bounds.height, fill: dark ? "#191919" : "white" });
    }
    // Text positions come from the rendered card. A different font or viewport
    // in the reader must not reflow the legend over the plot.
    function text(node, css) {
      if (!node.data.trim()) return;
      range.selectNodeContents(node);
      function line(value, rect) {
        if (!rect.width || !rect.height) return;
        const label = add("text", {
          x: rect.left - bounds.left, y: rect.top - bounds.top + rect.height / 2,
          "dominant-baseline": "central", fill: css.color, "font-size": css.fontSize,
          "font-weight": css.fontWeight, "font-style": css.fontStyle,
          "font-family": css.fontFamily + ", system-ui", textLength: rect.width,
          lengthAdjust: "spacingAndGlyphs", "xml:space": "preserve"
        });
        label.textContent = value;
      }
      if (range.getClientRects().length <= 1) return line(node.data, range.getBoundingClientRect());
      for (const match of node.data.matchAll(/\S+/g)) {
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        line(match[0], range.getBoundingClientRect());
      }
    }
    function paint(node) {
      if (node.matches("script,style,template,object,embed,iframe,.sr-only,.katex-mathml")) return;
      const css = getComputedStyle(node);
      if (css.display === "none" || css.visibility === "hidden" || css.opacity === "0") return;
      const rect = node.getBoundingClientRect();
      const box = { x: rect.left - bounds.left, y: rect.top - bounds.top, width: rect.width, height: rect.height };
      const border = parseFloat(css.borderTopWidth);
      if (rect.width && rect.height && (visible(css.backgroundColor) || border)) {
        const radius = css.borderTopLeftRadius;
        const side = Math.min(rect.width, rect.height);
        const rounded = radius.endsWith("%") ? parseFloat(radius) * side / 100 : parseFloat(radius) || 0;
        add("rect", { ...box, fill: visible(css.backgroundColor) ? css.backgroundColor : "none",
          rx: Math.min(side / 2, rounded),
          stroke: border ? css.borderTopColor : "none", "stroke-width": border });
      }
      if (node.matches("img,svg,canvas")) {
        const href = node.matches("img") && /^data:image\//i.test(node.src) ? node.src : snapshot(node);
        if (!href) throw new Error("Missing image");
        add("image", { ...box, href, preserveAspectRatio: css.objectFit === "fill" ? "none" : "xMidYMid meet" });
        return;
      }
      for (const child of node.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) paint(child);
        else if (child.nodeType === Node.TEXT_NODE) text(child, css);
      }
    }
    paint(card);
    return "data:image/svg+xml;base64," + base64(new XMLSerializer().serializeToString(svg));
  }

  function snapshot(el) {
    if (el.matches(CARD)) return cardSnapshot(el);
    if (el.localName === "svg") {
      // Preserve chart colours and text that depend on the ChatGPT stylesheet.
      const copy = el.cloneNode(true);
      const descendants = copy.querySelectorAll("*");
      const style = (src, dest) => {
        const computed = getComputedStyle(src);
        for (const prop of ["color", "fill", "stroke", "stroke-width", "font-family", "font-size", "font-weight", "opacity", "text-anchor"]) {
          dest.style.setProperty(prop, computed.getPropertyValue(prop));
        }
      };
      style(el, copy);
      el.querySelectorAll("*").forEach((child, i) => style(child, descendants[i]));
      copy.querySelectorAll("script,foreignObject").forEach(child => child.remove());
      for (const child of [copy, ...copy.querySelectorAll("*")]) {
        for (const attr of Array.from(child.attributes)) if (/^on/i.test(attr.name)) child.removeAttribute(attr.name);
      }
      const rect = el.getBoundingClientRect();
      copy.setAttribute("width", Math.round(rect.width));
      copy.setAttribute("height", Math.round(rect.height));
      return "data:image/svg+xml;base64," + base64(new XMLSerializer().serializeToString(copy));
    }
    let canvas = el;
    if (el.localName === "img") {
      if (!el.naturalWidth || !el.naturalHeight) return null;
      canvas = document.createElement("canvas");
      const scale = Math.min(1, 2000 / Math.max(el.naturalWidth, el.naturalHeight));
      canvas.width = el.naturalWidth * scale;
      canvas.height = el.naturalHeight * scale;
      canvas.getContext("2d").drawImage(el, 0, 0, canvas.width, canvas.height);
    }
    const url = canvas.toDataURL("image/png");
    return url.startsWith("data:image/") ? url : null;
  }

  const block = value => "\n\n" + value.trim() + "\n\n";
  const escape = value => value.replace(/([\\`*_[\]<>~$])/g, "\\$1");
  const clean = value => value.trim().replace(/\n{3,}/g, "\n\n");
  const mark = (value, delimiter) => {
    if (!value.trim()) return value;
    return value.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_, before, content, after) => before + delimiter + content + delimiter + after);
  };
  const fence = (text, min) => "`".repeat(Math.max(min, ...Array.from(text.matchAll(/`+/g), m => m[0].length + 1)));

  function findVisuals(root, range) {
    const visuals = new Set();
    for (const el of root.querySelectorAll(VISUAL)) {
      if ((!range || range.intersectsNode(el)) && isVisual(el) && !visuals.has(el.parentElement?.closest(CARD))) visuals.add(el);
    }
    return visuals;
  }

  function serialize(root, range, includeTextOnly = false) {
    const visuals = findVisuals(root, range);
    if (!includeTextOnly && !visuals.size) return null;

    let copied = 0, missing = 0, snapshots = 0, remaining = MAX_EMBED_CHARS;
    function visual(el) {
      let markdown;
      try {
        if (el.localName === "iframe") markdown = interactive(el);
        else {
          const image = snapshot(el);
          if (image) markdown = "![ChatGPT visualization](" + image + ")";
        }
      } catch { /* Cross-origin images and inaccessible frames cannot be exported. */ }
      if (!markdown || markdown.length > remaining) {
        missing++;
        const link = location.origin + location.pathname;
        return block("[View visualization in ChatGPT](<" + link + ">)");
      }
      copied++;
      if (el.localName !== "iframe") snapshots++;
      remaining -= markdown.length;
      return block(markdown);
    }

    function children(el) {
      return Array.from(el.childNodes, render).join("");
    }

    function selectedCode(el) {
      if (!range) return el.textContent;
      const selected = document.createRange();
      selected.selectNodeContents(el);
      if (el.contains(range.startContainer)) selected.setStart(range.startContainer, range.startOffset);
      if (el.contains(range.endContainer)) selected.setEnd(range.endContainer, range.endOffset);
      return selected.toString();
    }

    function render(node) {
      if (range && !range.intersectsNode(node)) return "";
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.data.trim() && node.data.includes("\n")) return "";
        const start = node === range?.startContainer ? range.startOffset : 0;
        const end = node === range?.endContainer ? range.endOffset : node.length;
        return escape(node.data.slice(start, end).replace(/\s+/g, " "));
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node.matches(SKIP)) return "";
      if (visuals.has(node)) return visual(node);
      if (node.matches("svg,img,canvas,iframe")) return "";
      if (node.matches("[data-math-source]")) {
        const tex = node.getAttribute("data-math-source");
        if (tex) return node.getAttribute("data-math-display") === "true" ? block("$$\n" + tex + "\n$$") : "$" + tex + "$";
      }
      if (node.matches(".katex-display, .katex")) {
        const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
        if (tex) return node.matches(".katex-display") ? block("$$\n" + tex + "\n$$") : "$" + tex + "$";
      }
      if (node.matches('[aria-hidden="true"]')) return "";
      if (node.localName === "pre") {
        const code = node.querySelector("code") || node;
        const language = code.className.match(/\blanguage-([\w+#.-]+)/)?.[1] || "";
        const value = selectedCode(code).replace(/\n$/, "");
        const ticks = fence(value, 3);
        return block(ticks + language + "\n" + value + "\n" + ticks);
      }
      if (node.localName === "code") {
        const value = selectedCode(node);
        const ticks = fence(value, 1);
        return ticks + value + ticks;
      }
      if (node.localName === "table") {
        const rows = Array.from(node.rows, row => Array.from(row.cells, cell => clean(children(cell)).replace(/\|/g, "\\|").replace(/\n/g, "<br>")));
        if (!rows.length) return "";
        rows.splice(1, 0, rows[0].map(() => "---"));
        return block(rows.map(row => "| " + row.join(" | ") + " |").join("\n"));
      }
      const inner = children(node);
      switch (node.localName) {
        case "br": return "  \n";
        case "hr": return block("---");
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
          return block("#".repeat(Number(node.localName[1])) + " " + inner.trim());
        case "p": case "div": case "section": case "figure": case "figcaption":
          return inner.trim() ? block(inner) : "";
        case "strong": case "b": return node.closest("h1,h2,h3,h4,h5,h6") ? inner : mark(inner, "**");
        case "em": case "i": return mark(inner, "*");
        case "del": case "s": return mark(inner, "~~");
        case "a": return /^https?:/.test(node.href) ? "[" + inner + "](<" + node.href + ">)" : inner;
        case "ul": case "ol": return block(inner);
        case "li": {
          const parent = node.parentElement;
          const marker = parent.localName === "ol" ? (parent.start + Array.from(parent.children).indexOf(node)) + ". " : "- ";
          return marker + clean(inner).replace(/\n/g, "\n" + " ".repeat(marker.length)) + "\n";
        }
        case "blockquote": return block("> " + clean(inner).replace(/\n/g, "\n> "));
        default: return inner;
      }
    }

    // Some ChatGPT layouts put the visualization between separate message
    // containers. Walk the turn in DOM order without copying its toolbars.
    function parts(node) {
      if (node.matches("[data-chatgpt-assistant-response]")) return render(node.querySelector("[data-response-body]") || node);
      if (node.matches(ASSISTANT + ", .markdown") || visuals.has(node)) return render(node);
      if (node.matches(SKIP)) return "";
      return Array.from(node.children, parts).join("");
    }
    const markdown = clean(parts(root));
    if (!markdown || (!includeTextOnly && !(copied + missing))) return null;
    return { markdown, copied, missing, snapshots };
  }

  let pending;
  let notice;
  function notify(message) {
    notice?.remove();
    const status = document.createElement("div");
    status.setAttribute("role", "status");
    status.textContent = message;
    status.style.cssText = "position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:2147483647;" +
      "background:Canvas;color:CanvasText;border:1px solid #8886;border-radius:12px;padding:10px 16px;" +
      "font:14px/1.4 system-ui;box-shadow:0 3px 20px #0002;pointer-events:none";
    document.body.append(status);
    notice = status;
    setTimeout(() => status.remove(), 3500);
  }

  function fromSelection() {
    if (document.activeElement?.matches("textarea, input, [contenteditable=true]")) return null;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const start = range.startContainer;
    const root = (start.nodeType === Node.ELEMENT_NODE ? start : start.parentElement)?.closest(TURN + ", " + ASSISTANT);
    const turn = root?.closest(TURN) || root;
    if (!turn?.contains(range.endContainer) || !isAnswer(turn)) return null;
    return serialize(turn, range);
  }

  function isAnswer(turn) {
    return turn.matches(ASSISTANT + ', [data-turn="assistant"]') || !!turn.querySelector(ASSISTANT);
  }

  // Identify rendered answers by element. If ChatGPT virtualizes one away while
  // the popup is open we must never silently copy a different answer by index.
  const ids = new WeakMap();
  function answers() {
    const turns = new Set();
    for (const node of document.querySelectorAll(ASSISTANT)) {
      const turn = node.closest(TURN) || node.closest("[data-chatgpt-assistant-response]") || node;
      if (!turn.closest('[data-message-author-role="user"], [hidden]') && turn.getClientRects().length) turns.add(turn);
    }
    return Array.from(turns);
  }

  // Page-world functions have no extension permissions. Copying is initiated
  // only by a trusted page gesture or by the extension popup in its own world.
  window[key] = {
    version,
    dispose() {
      observer.disconnect();
      window.removeEventListener("copy", onCopy, true);
      window.removeEventListener("click", onClick, true);
    },
    list() {
      return answers().map(turn => {
        if (!ids.has(turn)) ids.set(turn, crypto.randomUUID());
        const body = turn.querySelector("[data-response-body]") || turn.querySelector(ASSISTANT) || turn;
        const text = (body.querySelector("h1,h2,h3,p") || body).innerText.trim().replace(/\s+/g, " ");
        const bounds = turn.getBoundingClientRect();
        return {
          id: ids.get(turn), text: text.slice(0, 100), visuals: findVisuals(turn).size,
          visible: Math.max(0, Math.min(innerHeight, bounds.bottom) - Math.max(0, bounds.top))
        };
      });
    },
    get(id) {
      const turn = answers().find(el => ids.get(el) === id);
      return turn && serialize(turn, null, true);
    }
  };

  function addButtons() {
    for (const button of document.querySelectorAll(COPY)) {
      const turn = button.closest(TURN);
      if (!turn || !isAnswer(turn) || button.closest("pre,code,[data-dil-response],[data-response-body]")) continue;
      const anchor = button.closest("[data-markdown-copy]") || button;
      if (anchor.nextElementSibling?.hasAttribute("data-quartz-copy")) continue;
      const copy = document.createElement("button");
      copy.type = "button";
      copy.dataset.quartzCopy = "";
      copy.textContent = "Copy to Quartz";
      copy.style.cssText = "color:inherit;font:500 12px/1.3 system-ui;cursor:pointer;white-space:nowrap;width:max-content;min-width:max-content;flex:none;" +
        "background:transparent;padding:4px 8px;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:8px";
      anchor.after(copy);
    }
  }
  let scheduled = false;
  function scheduleButtons() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; addButtons(); });
  }
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && (node.matches(COPY) || node.querySelector(COPY))) {
          scheduleButtons();
          return;
        }
      }
    }
  });
  observer.observe(document, { childList: true, subtree: true });
  scheduleButtons();

  function onCopy(event) {
    if (!event.clipboardData || !event.isTrusted) return;
    const answer = pending?.answer || fromSelection();
    if (!answer) return;
    // New Note is a Markdown textarea. The existing-note editor requests
    // Breadboard's custom format. Both must receive the complete document.
    event.clipboardData.setData("text/plain", answer.markdown);
    event.clipboardData.setData("text/x-breadboard-markdown", answer.markdown);
    event.preventDefault();
    event.stopImmediatePropagation();
    if (pending) pending.written = true;
    notify(answer.missing
      ? "Copied for Quartz. Unavailable visuals were linked to ChatGPT."
      : !answer.copied ? "Copied text for Quartz. No loaded visuals found."
      : "Copied for Quartz with " + answer.copied + (answer.copied === 1 ? " visualization" : " visualizations") +
        (answer.snapshots ? " (" + answer.snapshots + " static)" : ""));
  }

  function onClick(event) {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    // Only the answer action, never a code block or a user message.
    const button = event.target.closest(COPY + ", [data-quartz-copy]");
    if (!button || button.closest("pre,code,[data-dil-response],[data-response-body]")) return;
    const turn = button.closest(TURN);
    if (!turn || !isAnswer(turn)) return;
    const answer = serialize(turn, null, button.hasAttribute("data-quartz-copy"));
    if (!answer) return;
    // A native copy event carries Chromium custom clipboard formats across
    // Breadboard's separate web and application sessions.
    pending = { answer, written: false };
    try {
      if (document.execCommand("copy") && pending.written) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    } finally { pending = null; }
  }
  window.addEventListener("copy", onCopy, true);
  window.addEventListener("click", onClick, true);
})();
