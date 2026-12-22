import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Chromium keeps ONE invalidation set for every rule in which :has() is not on
// the subject (`anchor:has(x) target`). When any element is added or removed
// below such an anchor, everything that set names is restyled. One rule that
// names "any element" (`:has(x) *`) or a common tag (`:has(x) span`) therefore
// taxes every DOM change on every page that loads the stylesheet.
//
// Measured on the Terminal home, 2026-12-03: an element insertion restyled
// 1,546 elements (23-38ms with the dock shut, several times that with the
// transcript open) and 8 elements once the rules below were made specific.
// The fix for a rule this test rejects is to keep :has() on the subject and
// pass the result down as a custom property (see --bb-sketch-glow in
// globals.css), or to end the selector in a class.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(root, "src");

// GenOffice is built into its own document (public/genoffice-editor), so its
// stylesheet never shares an invalidation set with the dashboard's pages.
const SEPARATE_DOCUMENTS = new Set(["vendor/genoffice", "vendor-overrides/genoffice"]);

function files(directory, extensions, out = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (SEPARATE_DOCUMENTS.has(path.relative(sourceRoot, full).replaceAll("\\", "/"))) continue;
    if (entry.isDirectory()) files(full, extensions, out);
    else if (extensions.some((extension) => entry.name.endsWith(extension))) out.push(full);
  }
  return out;
}

const relative = (file) => path.relative(root, file).replaceAll("\\", "/");

/** Replace every balanced (...) group, innermost first, with (). */
function collapseParens(selector) {
  let current = selector;
  for (;;) {
    const next = current.replace(/\([^()]*\)/g, "()");
    if (next === current) return current;
    current = next;
  }
}

/** The compound a non-subject :has() selector finally styles, or null. */
function styledCompoundAfterHas(selector) {
  const flat = collapseParens(selector.replace(/:global\(([^()]*)\)/g, "$1"));
  const at = flat.lastIndexOf(":has()");
  if (at < 0) return null;
  const after = flat.slice(at + ":has()".length);
  // No combinator after it: :has() is on the subject, which is the cheap form.
  if (!/[\s>+~]/.test(after)) return null;
  return after.trim().split(/[\s>+~]+/).filter(Boolean).pop() ?? null;
}

/** Split a selector list on the commas that are not inside parentheses. */
function topLevelList(prelude) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < prelude.length; index += 1) {
    const character = prelude[index];
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (character === "," && depth === 0) {
      parts.push(prelude.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(prelude.slice(start));
  return parts;
}

/** Every rule prelude (the text before a `{`), in one linear pass. */
function* preludes(css) {
  let start = 0;
  for (let index = 0; index < css.length; index += 1) {
    const character = css[index];
    if (character === "{") yield css.slice(start, index);
    if (character === "{" || character === "}" || character === ";") start = index + 1;
  }
}

// A tag that occurs once per document cannot fan out.
const SINGLETON_TAGS = new Set(["body", "html", "main"]);
// Rare enough on any page that naming it costs nothing: form labels.
const RARE_TAGS = new Set(["label"]);

test("no :has() rule ends in a universal or common-tag subject", () => {
  const offenders = [];
  for (const file of files(sourceRoot, [".css"])) {
    const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const prelude of preludes(css)) {
      if (!prelude.includes(":has(")) continue;
      for (const selector of topLevelList(prelude)) {
        if (!selector.includes(":has(")) continue;
        const compound = styledCompoundAfterHas(selector.trim());
        if (!compound) continue;
        const tag = /^(\*|[a-zA-Z][\w-]*)/.exec(compound)?.[1];
        // Starts with a class, id, attribute or pseudo-element: specific.
        if (!tag) continue;
        // A tag qualified by a class, id or attribute is specific as well.
        if (tag !== "*" && /[.#[]/.test(compound)) continue;
        if (SINGLETON_TAGS.has(tag) || RARE_TAGS.has(tag)) continue;
        offenders.push(`${relative(file)}: ${selector.trim().replace(/\s+/g, " ")}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("Tailwind group-has/peer-has variants are not used", () => {
  // They compile to `:is(:where(.group):has(x) *)`: a universal subject.
  const offenders = [];
  for (const file of files(sourceRoot, [".ts", ".tsx"])) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(/["'`\s](?:[\w-]+:)*(?:group|peer)-has-\[[^\s"'`]*/g)) {
      // Mentions inside a comment explain the rule rather than use it.
      const lineStart = source.lastIndexOf("\n", match.index) + 1;
      if (/^\s*(\/\/|\*|\/\*)/.test(source.slice(lineStart, match.index + 1))) continue;
      offenders.push(`${relative(file)}: ${match[0].trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("the chat row's actions use the specific replacement", () => {
  const sidebar = fs.readFileSync(path.join(sourceRoot, "app/components/hermes/terminal-sidebar.tsx"), "utf8");
  const globals = fs.readFileSync(path.join(sourceRoot, "app/globals.css"), "utf8");
  assert.match(sidebar, /"bb-chat-row-actions hidden group-hover:flex group-focus-within:flex"/);
  assert.match(globals, /\.bb-neu-conversation-row:has\(\[aria-describedby\]\) > \.bb-chat-row-actions \{\s*display: flex;/);
});

test("the dock's height reaches the page root once per gesture, not once per frame", () => {
  const client = fs.readFileSync(path.join(sourceRoot, "app/dashboard/dashboard-client.tsx"), "utf8");
  // The root write is behind settle(), and settle() is not reached mid-gesture.
  assert.match(client, /if \(!moving\(\)\) return settle\(height\);/);
  // The Terminal's bottom dock glides by its frame, so the frame's offset is
  // what says a glide is still under way, and its style is watched as well.
  assert.match(client, /const glider = dock\.closest<HTMLElement>\("\[data-terminal-dock-frame\]"\) \?\? dock;/);
  assert.match(client, /const moving = \(\) => dragging\(\) \|\| glider\.style\.transform !== "";/);
  assert.match(client, /if \(glider !== dock\) gesture\.observe\(glider, \{ attributes: true, attributeFilter: \["style"\] \}\);/);
  assert.match(client, /follower\.style\.setProperty\("--bb-dock-live-height"/);
  assert.match(client, /attributeFilter: \["data-terminal-resizing", "style"\]/);
  // The controls that ride the dock's edge read the live value first.
  const notepad = fs.readFileSync(path.join(sourceRoot, "app/new-tab/new-tab-notepad.module.css"), "utf8");
  const appearance = fs.readFileSync(path.join(sourceRoot, "app/components/page-appearance.module.css"), "utf8");
  assert.match(notepad, /var\(--bb-dock-live-height, var\(--bb-dock-height, 42px\)\)/);
  assert.match(appearance, /var\(--bb-dock-live-height, var\(--bb-dock-height, 0px\)\)/);
  assert.match(fs.readFileSync(path.join(sourceRoot, "app/new-tab/new-tab-notepad.tsx"), "utf8"), /data-dock-height-follower/);
  assert.match(fs.readFileSync(path.join(sourceRoot, "app/components/page-appearance.tsx"), "utf8"), /data-dock-height-follower/);
});

test("the dock plans clicks and drags around the resting height it actually has", () => {
  const layout = fs.readFileSync(path.join(sourceRoot, "lib/terminal-dock-layout.ts"), "utf8");
  assert.match(layout, /document\.querySelector\("\[data-terminal-dock\]"\)/);
  assert.match(layout, /getPropertyValue\("--terminal-collapsed-height"\)/);
  // The Terminal home is the page that overrides it.
  const home = fs.readFileSync(path.join(sourceRoot, "app/new-tab/combined-home.module.css"), "utf8");
  assert.match(home, /--terminal-collapsed-height: var\(--terminal-bar-height, 42px\);/);
});

test("an opening dock takes its body surface before React knows it is open", () => {
  const terminal = fs.readFileSync(path.join(sourceRoot, "app/components/hermes/dashboard-agent-terminal.tsx"), "utf8");
  assert.match(terminal, /: bodyMounted \|\| glide === "opening"\s*\? "var\(--terminal-body-surface, var\(--paper-surface\)\)"/);
});
