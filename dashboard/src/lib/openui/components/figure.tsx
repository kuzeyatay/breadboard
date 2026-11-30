"use client";

import { defineComponent } from "@openuidev/react-lang";
import { ImageIcon } from "lucide-react";
import { useState } from "react";
import { z } from "zod/v4";
import { ChatImageViewer } from "@/app/components/chat-markdown-image";
import { cx, webUrl } from "./style";

/**
 * A Garden asset or page of this app: one leading slash, no protocol, no
 * "//host". Everything else must be an absolute http(s) URL.
 */
export function figureUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^\/(?![/\\])[^\s\u0000-\u001f]*$/.test(text) && !text.includes("..")) return text;
  return webUrl(text);
}

type FigureProps = { src: string; caption: string; source?: string | null; href?: string | null; fit?: string | null; full?: string | null };

/**
 * One found picture with what it shows and where it is from. Photo strips are
 * built from these by the server (companion-photos.ts), never written by a
 * model: `src` is a Garden image of the reader's own documents or a photo the
 * search verified.
 *
 * The picture and the words under it do different things, as a reader
 * expects: clicking the picture enlarges it (the same viewer as images in an
 * answer), and clicking the caption opens the page it came from.
 */
function FigureCard(props: FigureProps) {
  const src = figureUrl(props.src);
  const href = figureUrl(props.href);
  const full = figureUrl(props.full);
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  const [open, setOpen] = useState(false);
  // The larger original may refuse to be shown elsewhere; the picture already on the page always can be.
  const [fullFailed, setFullFailed] = useState(false);
  const caption = typeof props.caption === "string" ? props.caption.trim() : "";
  const source = typeof props.source === "string" ? props.source.trim() : "";
  const shown = Boolean(src) && state !== "failed";
  const frame = cx("iui-image", props.fit === "contain" && "is-contain", state === "loaded" && "is-loaded");
  const frameStyle = { aspectRatio: 1.33, borderRadius: "var(--iui-radius-lg)" };
  const words = (
    <>
      <span className="bb-figure-caption">{caption}</span>
      {source ? <span className="bb-figure-source">{source}</span> : null}
    </>
  );
  return (
    <figure className="bb-figure">
      {shown ? (
        <button type="button" className={cx(frame, "bb-figure-enlarge")} style={frameStyle} onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={`Enlarge: ${caption}`} title="Click to enlarge">
          <img src={src!} alt={caption} loading="lazy" referrerPolicy="no-referrer" onLoad={() => setState("loaded")} onError={() => setState("failed")} />
        </button>
      ) : (
        <div className={frame} style={frameStyle} role="img" aria-label={caption}>
          <ImageIcon aria-hidden className="iui-image-empty" strokeWidth={1.5} />
        </div>
      )}
      <figcaption>
        {href ? (
          <a className="bb-figure-link" href={href} target={href.startsWith("/") ? undefined : "_blank"} rel="noopener noreferrer" title={source ? `Open ${source}` : "Open the source"}>
            {words}
          </a>
        ) : words}
      </figcaption>
      {open && shown ? (
        <ChatImageViewer src={full && !fullFailed ? full : src!} alt={caption} onClose={() => setOpen(false)} onError={full && !fullFailed ? () => setFullFailed(true) : undefined} />
      ) : null}
    </figure>
  );
}

export const Figure = defineComponent({
  name: "Figure",
  props: z.object({
    src: z.string(),
    caption: z.string(),
    source: z.string().optional(),
    href: z.string().optional(),
    fit: z.enum(["cover", "contain"]).optional(),
    full: z.string().optional(),
  }),
  description: "A found picture with its caption and source. Placed by the app, not written by hand.",
  component: ({ props }) => <FigureCard {...props} />,
});
