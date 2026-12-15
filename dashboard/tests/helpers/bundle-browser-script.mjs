import { build } from "esbuild";

// These fixtures serve an in-memory script. Keep the corresponding CSS
// and fonts with it so the browser lays out the real menus and math.
export const fixtureFonts = {
  ".woff": "dataurl",
  ".woff2": "dataurl",
  ".ttf": "dataurl",
};

export async function bundleBrowserScript(options) {
  const bundle = await build({
    outfile: "fixture.js",
    ...options,
    write: false,
    loader: { ...fixtureFonts, ".module.css": "local-css", ...options.loader },
  });
  const scripts = bundle.outputFiles.filter(file => file.path.endsWith(".js"));
  if (scripts.length !== 1) throw new Error("Expected one browser fixture script");
  const styles = bundle.outputFiles
    .filter(file => file.path.endsWith(".css"))
    .map(file => file.text)
    .join("\n");
  if (!styles) return scripts[0].text;
  const css = JSON.stringify(styles).replaceAll("<", "\\u003c");
  return [
    "{ const style = document.createElement('style');",
    "  style.textContent = " + css + ";",
    "  document.head.appendChild(style); }",
    scripts[0].text,
  ].join("\n");
}
