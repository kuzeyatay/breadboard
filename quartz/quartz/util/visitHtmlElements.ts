import type { Element, Parents } from "hast"

type Visitor = (node: Element, index: number, parent: Parents) => void | number

/**
 * Visit the elements of a rendered page in document order. Unlike Markdown
 * transforms, these passes need only the immediate parent. Avoid constructing
 * a path and visitor function per node, especially for the expanded KaTeX DOM.
 * A visitor replacing its current node may return the next sibling index.
 */
export function visitHtmlElements(parent: Parents, visitor: Visitor): void {
  for (let i = 0; i < parent.children.length; ) {
    const child = parent.children[i]
    if (child.type === "element") {
      const next = visitor(child, i, parent)
      if (typeof next === "number") {
        i = next
        continue
      }
    }
    if ("children" in child && child.children.length) visitHtmlElements(child, visitor)
    i++
  }
}
