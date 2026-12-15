import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import * as office from "../src/lib/office/types.ts";
import * as rootGarden from "../src/lib/spaces/root-garden.ts";

// Exercise the actual page redirects without opening a database or starting Quartz.
function component(path, imports) {
  const source = fs.readFileSync(new URL("../src/app/" + path + ".tsx", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "tsx", format: "cjs", jsx: "automatic" });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(name => imports[name] ?? (() => null), mod, mod.exports);
  return mod.exports.default;
}

function fixture() {
  const quartz = [];
  const garden = slug => ({ slug, name: slug === "root" ? "Studio" : "Root", isOwner: slug !== "public" });
  const context = { scope: { userId: 7 }, store: { get: (_, id) => ({ id, path: "Spaces/Poster.png", name: "Poster.png" }) } };
  const imports = {
    react: { cache: fn => fn, useState: initial => [initial, () => {}] },
    "react/jsx-runtime": jsxRuntime,
    "next-auth/next": { getServerSession: async () => ({ user: { id: "7" } }) },
    "next/navigation": { redirect: href => { throw new URL(href, "https://breadboard.test"); } },
    "@/app/actions/clusters": { getReadableCluster: (_, slug) => garden(slug) },
    "@/lib/garden-files/server": { gardenFileContext: async () => context },
    "@/lib/garden-note-navigation": { resolveGardenNoteSlug: (_, __, note) => note },
    "@/lib/office/types": office,
    "@/lib/office/types.ts": office,
    "@/lib/spaces/root-garden": rootGarden,
    "@/lib/spaces/garden-save.ts": { ownedGardenScope: () => context },
    "@/lib/db": { prepare: () => ({ get: (slug, userId) => userId === 7 && garden(slug) }) },
    "@/lib/profile/navbar-shortcuts-store.ts": { getNavbarFlowers: () => false, getNavbarShortcuts: () => ({}) },
    "@/lib/quartz-publish": { ensureGardenPublicationForView: () => quartz.push("publish") },
    "@/lib/quartz-view-lease": { openQuartzViewLease: () => quartz.push("lease") },
    "@/lib/quartz-url": { resolveQuartzBaseUrl: () => "http://localhost" },
  };
  const page = component("garden/[clusterSlug]/page", imports);
  const reader = (clusterSlug, searchParams) => page({ params: { clusterSlug }, searchParams });
  return { imports, reader, quartz };
}

async function redirected(operation) {
  const result = await operation.catch(error => { if (error instanceof URL) return error; throw error; });
  assert.ok(result instanceof URL, "Expected a redirect");
  return result;
}

test("an old direct Root file link reaches the Spaces editor without starting Quartz or redirecting again", async () => {
  const { imports, reader, quartz } = fixture();
  const direct = component("garden/[clusterSlug]/files/[fileId]/page", imports);
  const fileId = "file & 1";
  const link = await redirected(direct({ params: { clusterSlug: "root-2", fileId } }));
  const edit = link.pathname === "/garden/root-2"
    ? await redirected(reader("root-2", Object.fromEntries(link.searchParams))) : link;
  assert.equal(edit.pathname, "/spaces/edit");
  const searchParams = Object.fromEntries(edit.searchParams);
  assert.deepEqual(searchParams, { garden: "root-2", file: fileId });
  const editor = await component("spaces/edit/page", imports)({ searchParams });
  assert.equal(editor.props.children.props.file.id, fileId);
  assert.deepEqual(quartz, []);
});

test("old Root links preserve Ask Bread and open the assistant on a saved file chat", async () => {
  const { imports, reader, quartz } = fixture();
  const ask = "Show A & B";
  const edit = await redirected(reader("root-2", { file: "doc", ask, chat: "1" }));
  assert.equal(edit.pathname, "/spaces/edit");
  assert.deepEqual(Object.fromEntries(edit.searchParams), { garden: "root-2", file: "doc", ask, chat: "1" });
  imports["next/navigation"].useSearchParams = () => edit.searchParams;
  imports["@/app/components/hermes/garden-assistant-switch"] = ({ initialOpen }) => initialOpen ? "Chat open" : "Chat closed";
  const shell = component("spaces/spaces-shell", imports);
  assert.match(renderToStaticMarkup(shell({ trail: ["Docs"] })), /Chat open/);
  edit.searchParams.delete("chat");
  assert.match(renderToStaticMarkup(shell({ trail: ["Docs"] })), /Chat closed/);
  assert.deepEqual(quartz, []);
});

test("named workspaces, public readers, cross-garden links and notes stay in Quartz", async () => {
  const { reader, quartz } = fixture();
  await reader("root", { file: "doc" });
  await reader("public", { file: "doc" });
  await reader("root-2", { file: "doc", fileGarden: "other" });
  await reader("root-2", { note: "notes/plan" });
  assert.deepEqual(quartz, Array(4).fill(["publish", "lease"]).flat());
});
