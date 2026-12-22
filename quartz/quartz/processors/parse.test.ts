import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Root } from "mdast"
import { degradeRawHtmlNodesForRetry, parserConcurrency } from "./parse"

describe("parser worker count", () => {
  it("avoids worker startup for small jobs and respects the configured worker limit", () => {
    for (const n of [0, 1, 12, 31, 32, 72, 96]) assert.equal(parserConcurrency(n, 4), 1)
    for (const n of [97, 137, 192]) assert.equal(parserConcurrency(n, 4), 2)
    assert.equal(parserConcurrency(193, 16), 3)
    assert.equal(parserConcurrency(289, 4), 4)
    assert.equal(parserConcurrency(512, 2), 2)
    assert.equal(parserConcurrency(512, 1), 1)
    assert.equal(parserConcurrency(256), 2)
    assert.equal(parserConcurrency(5000), 4)
  })
})

describe("malformed raw HTML recovery", () => {
  it("preserves readable table text while removing a truncated closing tag", () => {
    const tree: Root = {
      type: "root",
      children: [
        {
          type: "html",
          value:
            "<table><tr><td>Course</td><td>5XTA0</td></tr>" +
            "<tr><td>Prior knowledge</td><td>5ETC0</td></t",
        },
      ],
    }

    assert.equal(degradeRawHtmlNodesForRetry(tree), 1)
    assert.deepEqual(tree, {
      type: "root",
      children: [
        {
          type: "text",
          value: "Course | 5XTA0\nPrior knowledge | 5ETC0",
        },
      ],
    })
  })

  it("leaves ordinary Markdown trees unchanged", () => {
    const tree: Root = {
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value: "Safe" }] }],
    }
    const before = structuredClone(tree)

    assert.equal(degradeRawHtmlNodesForRetry(tree), 0)
    assert.deepEqual(tree, before)
  })
})
