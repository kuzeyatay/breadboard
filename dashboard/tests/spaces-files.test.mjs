import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import sharp from "sharp";
import { blankOfficeFile } from "../src/lib/office/blank.ts";
import { officeKindForName, spacesEditHref, spacesKindForPath, spacesStudio } from "../src/lib/office/types.ts";
import { gardenFileCapabilities } from "../src/lib/garden-files/types.ts";
import { readSpacesDestination, resolveSpacesDestination, storeSpacesDestination } from "../src/lib/spaces/root-garden.ts";

test("a new design is a white 1080 px PNG canvas", async () => {
  const meta = await sharp(Buffer.from(await blankOfficeFile("png", "Poster"))).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 1080);
  assert.equal(meta.height, 1080);
});

test("a new whiteboard is an AFFiNE page that opens in edgeless mode", async () => {
  const zip = await JSZip.loadAsync(await blankOfficeFile("affine", "Board", { whiteboard: true }));
  assert.deepEqual(JSON.parse(await zip.file("info.json").async("string")), { format: "breadboard-affine", version: 1, mode: "edgeless" });
  assert.equal(gardenFileCapabilities("Board.affine").editor, "affine");
});

test("images and videos count as Spaces files only inside a Spaces folder", () => {
  assert.equal(spacesKindForPath("photos/cat.png"), null);
  assert.equal(spacesKindForPath("Spaces/Poster.png")?.tab, "designs");
  assert.equal(spacesStudio("Office/Trailer.mp4"), "video");
  assert.equal(spacesKindForPath("notes/Plan.docx")?.tab, "docs");
  assert.equal(officeKindForName("Plan.affine")?.label, "Pages");
});

test("unassigned files reopen in the standalone Spaces editor, including a suffixed Root slug", () => {
  const file = { id: "file & 1", gardenId: "root-2", gardenName: "Root" };
  const url = new URL(spacesEditHref(file, "Draw a rose & label it"), "https://breadboard.test");
  assert.equal(url.pathname, "/spaces/edit");
  assert.deepEqual(Object.fromEntries(url.searchParams), { garden: file.gardenId, file: file.id, ask: "Draw a rose & label it" });
  const named = new URL(spacesEditHref({ ...file, gardenId: "root", gardenName: "Studio" }), url);
  assert.equal(named.pathname, "/garden/root");
  assert.deepEqual(Object.fromEntries(named.searchParams), { file: file.id, fileGarden: "root" });
});

test("the destination picker distinguishes no workspace from a workspace with slug none", () => {
  const choices = [{ slug: "root-2", name: "Root" }, { slug: "studio", name: "Studio" }, { slug: "none", name: "None" }];
  const restore = stored => resolveSpacesDestination(choices, readSpacesDestination(stored));
  assert.equal(restore(null), "studio");
  assert.equal(restore("studio"), "studio");
  assert.equal(restore("none"), "");
  for (const selection of ["", "studio", "none"]) assert.equal(restore(storeSpacesDestination(selection)), selection);
});
