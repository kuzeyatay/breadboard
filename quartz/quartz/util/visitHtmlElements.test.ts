import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Element, Parents, Root } from "hast"
import { visit } from "unist-util-visit"
import { neutralizeInvalidTagNames } from "../processors/sanitizeTagNames"
import { visitHtmlElements } from "./visitHtmlElements"

function tag(tagName: string, ...children: Element[]): Element {
  return { type: "element", tagName, properties: {}, children }
}

describe("rendered HTML passes", () => {
  it("preserves document order and live parent indexes after expanding a reference", () => {
    const tree: Root = {
      type: "root",
      children: [
        { type: "text", value: "before" },
        tag("article", tag("a"), tag("blockquote"), tag("pre", tag("code"))),
        { type: "comment", value: "ignored" },
        tag("footer"),
      ],
    }
    const previous = structuredClone(tree)
    const trace = (events: string[]) => (node: Element, index: number, parent: Parents) => {
      assert.equal(parent.children[index], node)
      events.push([parent.type === "element" ? parent.tagName : parent.type, index, node.tagName].join("/"))
      if (node.tagName === "blockquote") node.children = [tag("h2"), tag("span", tag("strong"))]
      if (node.tagName === "a") node.children.push(tag("svg", tag("path")))
    }
    const before: string[] = []
    const after: string[] = []
    const original = trace(before)
    visit(previous, "element", (node, i, parent) => original(node, i!, parent!))
    visitHtmlElements(tree, trace(after))
    assert.deepEqual(after, before)
    assert.deepEqual(tree, previous)
  })

  it("repairs nested invalid tags and still visits adjacent siblings", () => {
    const tree: Root = {
      type: "root",
      children: [tag("bad name", tag("b", tag("bad<name")), tag("em")), tag("bad>name"), tag("i")],
    }
    assert.equal(neutralizeInvalidTagNames(tree), 3)
    assert.deepEqual(tree.children, [
      { type: "text", value: "<bad name " },
      { ...tag("b"), children: [{ type: "text", value: "<bad<name " }] },
      tag("em"),
      { type: "text", value: "<bad>name " },
      tag("i"),
    ])
    assert.equal(neutralizeInvalidTagNames(tree), 0)
  })
})
