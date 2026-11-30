"use client";

import { defineComponent } from "@openuidev/react-lang";
import { ImageIcon } from "lucide-react";
import { useState } from "react";
import { z } from "zod/v4";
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

type FigureProps = { src: string; caption: string; source?: string | null; href?: string | null; fit?: string | null };

/**
 * One found picture with what it shows and where it is from. Photo strips are
 * built from these by the server (companion-photos.ts), never written by a
 * model: `src` is a Garden image of the reader's own documents or a photo the
 * search verified, and `href` opens the page it came from.
 */
function FigureCard(props: FigureProps) {
  const src = figureUrl(props.src);
  const href = figureUrl(props.href);
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  const caption = typeof props.caption === "string" ? props.caption.trim() : "";
  const source = typeof props.source === "string" ? props.source.trim() : "";
  const picture = (
    <div
      className={cx("iui-image", props.fit === "contain" && "is-contain", state === "loaded" && "is-loaded")}
      style={{ aspectRatio: 1.33, borderRadius: "var(--iui-radius-lg)" }}
      role={src && state !== "failed" ? undefined : "img"}
      aria-label={src && state !== "failed" ? undefined : caption}
    >
      {src && state !== "failed" ? (
        <img src={src} alt={caption} loading="lazy" referrerPolicy="no-referrer" onLoad={() => setState("loaded")} onError={() => setState("failed")} />
      ) : (
        <ImageIcon aria-hidden className="iui-image-empty" strokeWidth={1.5} />
      )}
    </div>
  );
  return (
    <figure className="bb-figure">
      {href ? (
        <a href={href} target={href.startsWith("/") ? undefined : "_blank"} rel="noopener noreferrer" aria-label={`Open the source of: ${caption}`}>
          {picture}
        </a>
      ) : picture}
      <figcaption>
        <span className="bb-figure-caption">{caption}</span>
        {source ? <span className="bb-figure-source">{source}</span> : null}
      </figcaption>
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
  }),
  description: "A found picture with its caption and source. Placed by the app, not written by hand.",
  component: ({ props }) => <FigureCard {...props} />,
});
