import fs from "node:fs";
import { registerHooks } from "node:module";

// Mirror the dashboard's Next/TypeScript module resolution in plain Node tests.
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier === "next/server") return next("next/server.js", context);
  const file = specifier.startsWith("@/")
    ? new URL("../../src/" + specifier.slice(2), import.meta.url)
    : /^\.{1,2}\//.test(specifier) && context.parentURL?.startsWith("file:") ? new URL(specifier, context.parentURL) : null;
  if (file) {
    for (const suffix of ["", ".ts", "/index.ts"]) {
      const url = new URL(file.href + suffix);
      if (fs.statSync(url, { throwIfNoEntry: false })?.isFile()) return { url: url.href, shortCircuit: true };
    }
  }
  return next(specifier, context);
} });
