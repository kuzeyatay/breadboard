"use client";

import { defineComponent } from "@openuidev/react-lang";
import { z } from "zod/v4";
import { ChatFigure } from "@/app/components/chat-markdown-image";
import { webUrl } from "./style";

/**
 * A Garden asset or page of this app: one leading slash, no protocol, no
 * "//host". Everything else must be an absolute http(s) URL.
 */
export function figureUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.startsWith("/")) {
    // The Garden inventory can contain unescaped file names as well as URLs.
    // Encode only spaces so an existing %20 (or a ?note= value) stays intact.
    const local = text.replaceAll(" ", "%20");
    if (!/^\/(?!\/)[^\\\s\p{Cc}]*$/u.test(local) || local.replace(/%2e/gi, ".").includes("..")) return null;
    return local;
  }
  return webUrl(text);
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
  component: ({ props }) => (
    <ChatFigure
      key={props.src}
      src={figureUrl(props.src) ?? ""}
      alt={typeof props.caption === "string" ? props.caption.trim() : ""}
      source={typeof props.source === "string" ? props.source.trim() : ""}
      href={figureUrl(props.href)}
      full={figureUrl(props.full)}
      fit={props.fit === "contain" ? "contain" : "cover"}
    />
  ),
});
