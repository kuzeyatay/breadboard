import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createRequire } from "node:module";
import { transformSync } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as saves from "../src/lib/pdf-save-client.ts";

test("the persistent PDF status protects a pending or failed save on the next route until retry succeeds", async t => {
  const source = fs.readFileSync(new URL("../src/app/components/pdf-save-status.tsx", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "tsx", format: "cjs", jsx: "automatic" });
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    name => name === "@/lib/pdf-save-client" ? saves : require(name), module, module.exports,
  );
  const markup = () => renderToStaticMarkup(createElement(module.exports.default));
  const queue = saves.pdfSaveQueue("/local-garden/pdf/1", "Test document");
  let online = false;
  t.mock.method(globalThis, "fetch", async () => {
    if (!online) throw Error("offline");
    return Response.json({});
  });
  assert.equal(markup(), "");
  const upload = queue.enqueue(async () => new Uint8Array([1]));
  assert.match(markup(), /data-tab-keepalive="true"/);
  assert.equal(await upload, false);
  assert.match(markup(), /data-tab-keepalive="true"/);
  assert.match(markup(), /Retry saving/);
  online = true;
  assert.equal(await queue.flush(), true);
  assert.equal(markup(), "");
});
