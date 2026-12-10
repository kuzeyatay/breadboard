import { ComponentChildren } from "preact"
import { htmlToJsx } from "../../util/jsx"
import { deferLongDocumentBlocks } from "../../util/longDocument"
import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "../types"
// @ts-ignore
import sourceVisualsScript from "../scripts/sourceVisuals.inline"
// @ts-ignore
import imageViewerScript from "../scripts/imageViewer.inline"
import imageViewerStyle from "../styles/imageViewer.scss"
// @ts-ignore
import pageUnderstandingScript from "../scripts/pageUnderstanding.inline"
import pageUnderstandingStyle from "../styles/pageUnderstanding.scss"
// @ts-ignore
import readingDwellScript from "../scripts/readingDwell.inline"
import longDocumentStyle from "../styles/longDocument.scss"
import { pageAuthorshipStatus } from "../../../../dashboard/src/lib/page-authorship"

const Content: QuartzComponent = ({ fileData, tree }: QuartzComponentProps) => {
  const content = htmlToJsx(fileData.filePath!, deferLongDocumentBlocks(tree)) as ComponentChildren
  const classes: string[] = fileData.frontmatter?.cssclasses ?? []
  const classString = ["popover-hint", ...classes].join(" ")
  const authorship = pageAuthorshipStatus(fileData.frontmatter as Record<string, unknown>)
  // ContentMeta reads these to restore the status line on older scoped publications.
  return (
    <article
      class={classString}
      data-authorship={authorship.label}
      data-authorship-state={authorship.state}
      data-authorship-score={authorship.score}
      data-authorship-breakdown={authorship.breakdown}
    >
      {content}
    </article>
  )
}

Content.afterDOMLoaded = `${sourceVisualsScript}\n${imageViewerScript}\n${pageUnderstandingScript}\n${readingDwellScript}`
Content.css = `${imageViewerStyle}\n${pageUnderstandingStyle}\n${longDocumentStyle}`

export default (() => Content) satisfies QuartzComponentConstructor
