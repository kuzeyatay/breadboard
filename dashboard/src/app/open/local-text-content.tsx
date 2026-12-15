import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { normalizeMathDelimiters } from "@/lib/chat-markdown-math";
import ChatMarkdownImage from "@/app/components/chat-markdown-image";

// Only Breadboard's permission-checked garden image route can load implicitly.
// Never resolve arbitrary disk paths or request external images in a local note.
const GARDEN_IMAGE = /^\/[a-z0-9_-]+\/assets\/(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*\.(?:png|jpe?g|gif|webp|avif)$/i;

export default function LocalTextContent({ content, markdown }: { content: string; markdown: boolean }) {
  if (!markdown) {
    return <pre className="whitespace-pre-wrap font-mono text-sm leading-6 [overflow-wrap:anywhere]">{content}</pre>;
  }
  return (
    <article className="chat-markdown text-base leading-7 [&_h1]:my-6 [&_h1]:text-3xl [&_h2]:mt-8 [&_h2]:text-2xl [&_h3]:mt-6 [&_h3]:text-xl [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_hr]:my-6">
      <ReactMarkdown skipHtml remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={{
        img: ({ src, alt }) => typeof src === "string" && GARDEN_IMAGE.test(src)
          ? <ChatMarkdownImage src={src} alt={alt} />
          : <span className="italic text-[var(--ink-muted)]">{alt || "Image"}</span>,
        a: ({ href, children }) => href && /^(?:https?:\/\/|#)/i.test(href)
          ? <a href={href} rel="noreferrer">{children}</a> : <>{children}</>,
        table: ({ children }) => <div className="chat-table-frame"><table>{children}</table></div>,
        pre: ({ children }) => <div className="chat-code-block"><pre>{children}</pre></div>,
      }}>
        {normalizeMathDelimiters(content)}
      </ReactMarkdown>
    </article>
  );
}
