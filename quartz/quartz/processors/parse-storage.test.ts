import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { test, type TestContext } from "node:test"
import { defaultProcessedContent } from "../plugins/vfile"
import { aliasSlugsFromSource } from "../plugins/transformers/frontmatter"
import { SlugIndex, type BuildCtx } from "../util/ctx"
import { type FilePath, type FullSlug, transformLink } from "../util/path"
import { registerAliasSlugs } from "./parse"
import { createTreeSpill, openTree, storeTree } from "./treeSpill"

function scratch(t: TestContext) {
  const parent = resolve(tmpdir())
  const dir = mkdtempSync(join(parent, "quartz-parse-"))
  t.after(() => {
    assert(resolve(dir).startsWith(parent + sep + "quartz-parse-"))
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test("bounded alias reads match full-file front matter across batches and large files", async t => {
  const dir = scratch(t)
  const sources = [
    "",
    "no header\n---\nalias: not-a-page\n---",
    "---\nalias: one\n---\n" + "Some body".repeat(8192),
    "\uFEFF---\r\naliases: [two, one]\r\npermalink: /a/three\r\n---\r\nbody",
    "---\ntitle: " + "é".repeat(5000) + "\nalias: four\n---\nbody",
    "---\nalias: five",
    "---\nalias: [bad\n---\n",
    "----\nalias: nope\n---\n",
    "---toml\nalias = \"six\"\n---\n",
    "---\nalias: seven\n---\n---\nalias: ignored\n---",
    "---\naliases: [one, eight]\n---\n",
  ]
  const paths = sources.map((source, i) => {
    const file = join(dir, i + ".md") as FilePath
    writeFileSync(file, source)
    return file
  })
  paths.splice(5, 0, join(dir, "absent.md") as FilePath)
  const allSlugs = ["Garden/a", "Garden/a", "Garden/b"] as FullSlug[]
  const expected = [...new Set([...allSlugs, ...sources.flatMap(s => aliasSlugsFromSource(Buffer.from(s)))])]
  const ctx = { allSlugs } as BuildCtx
  await registerAliasSlugs(ctx, paths)
  assert.equal(ctx.allSlugs, allSlugs)
  assert.deepEqual(ctx.allSlugs, expected)
  for (const slug of ["one", "two", "four", "seven", "eight"]) assert(ctx.slugIndex?.has(slug as FullSlug))
  assert(!ctx.slugIndex?.has("ignored" as FullSlug))
})

test("indexed and ordinary links agree on local folders, ambiguity, new aliases and replacements", () => {
  const allSlugs = ["foo/page", "bar/page", "foo/topic/index", "foo/note", "foo/note"] as FullSlug[]
  const index = new SlugIndex(allSlugs)
  const check = (slugs = allSlugs) => {
    for (const src of ["foo/one", "other/one"] as FullSlug[]) {
      for (const target of ["page", "note", "note#ref", "topic", "missing", "foo/page", "./note", "bar/alias"]) {
        for (const strategy of ["shortest", "relative", "absolute"] as const) {
          const opts = { strategy, allSlugs: slugs }
          assert.equal(transformLink(src, target, { ...opts, index }), transformLink(src, target, opts))
        }
      }
    }
  }
  assert.equal(allSlugs.length, 4)
  check()
  index.add("foo/note" as FullSlug)
  assert.equal(index.unique("note"), "foo/note")
  index.add("bar/note" as FullSlug)
  index.add("bar/alias" as FullSlug)
  assert.equal(index.unique("note"), null)
  check()
  check(["different/note", "different/page"] as FullSlug[])
})

test("workers transfer metadata only, with lazy page and transclusion reads restored in the parent", t => {
  const output = scratch(t)
  const spill = createTreeSpill({ argv: { output } } as BuildCtx)!
  assert.equal(createTreeSpill({ argv: { output, watch: true } } as BuildCtx), null)
  for (const n of [33, 1, 65]) {
    const original = defaultProcessedContent({ slug: ("foo/" + n) as FullSlug })
    original[0].children.push({ type: "text", value: "rendered " + n })
    original[1].data.htmlAst = original[0]
    original[1].message("ignored after render")
    const packet = structuredClone(storeTree(spill.directory, n, original))
    assert(!("htmlAst" in packet.file.data))
    assert.equal(packet.file.messages.length, 0)
    assert(!JSON.stringify(packet).includes("rendered"))
    const restored = openTree(spill.directory, packet)
    assert.equal(restored[1].data.slug, "foo/" + n)
    assert.deepEqual(restored[0], original[0])
    restored[0].children.length = 0
    assert.deepEqual(restored[1].data.htmlAst, original[0])
  }
  const ordinary = spill.stash(defaultProcessedContent({}))
  assert(!("htmlAst" in ordinary[1].data))
  assert.deepEqual(ordinary[0], { type: "root", children: [] })
  spill.dispose()
})
