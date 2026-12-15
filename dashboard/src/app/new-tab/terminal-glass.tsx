"use client";

// Liquid glass (github.com/bilalgursen/liquid-glass, MIT, vendored in
// src/vendor/liquid-glass) on the Terminal's existing widgets, buttons and
// search field. Each keeps its markup; this passes the library's own settings:
// GlassCard's for cards and buttons, GlassSearch's for the search field.
//
// Put <TerminalGlass /> as the FIRST child of the element that becomes glass.
// Outside the Terminal home with its ambient wallpaper (no provider) it renders
// nothing and the element keeps its CSS look; that look also shows before the
// first glass frame and without WebGL2.
//
// The glass and wallpaper use the same rendered frame. The DOM snapshot
// remains the fallback for pages without the wallpaper.

import { createContext, startTransition, useContext, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { GlassLayer, GlassStyles, type GlassDroplet, type GlassOptics } from "@/vendor/liquid-glass/glass-layer";
import { GlassLens } from "@/vendor/liquid-glass/glass-lens";
import { GlassButton, type GlassButtonProps } from "@/vendor/liquid-glass/glass-button";

export const TerminalGlassContext = createContext(false);
/** Whether the Terminal is in its dark theme: light glass is shaded more lightly. */
const TerminalGlassDark = createContext(true);

/**
 * Clear glass as the kit draws it, lit, over a `bezel` bend: the rim is a
 * rounded bevel that pulls what lies behind it straight in (wider and stronger
 * than the default so it reads over a soft wallpaper). Its edge has no fixed
 * line: it is lit by the kit's rim light, fresnel glow and inner shading, and
 * it mirrors the page around it (`mirror`), so the rim takes the colour of the
 * wallpaper that faces it and changes as that does. The rim light leans
 * towards the cursor. GlassCard turns all of that light off (light: 0) for a
 * flat white line, which read as a painted border. No tint.
 */
const CARD_OPTICS: GlassOptics = {
  bendMode: "bezel",
  bendDepth: 0.45,
  // GlassLayer already measures the host. Cap the bend there, in the same pass.
  bezelLimit: 28,
  refraction: 3,
  dispersion: 0.3,
  frostMix: 1,
  frostEdge: 0,
  saturation: 1.5,
  light: 1,
  rim: 1,
  mirror: 1.6,
  cursorLight: true,
  shadow: 0,
};
const CARD_BLUR = 1;
/** Light theme: a white frost and more blur, Apple's "regular" glass in light mode. */
const LIGHT_TINT = 0.32;
const LIGHT_BLUR = 4;
const CARD_SHADOW = "0 16.5px 36px rgba(0, 0, 0, 0.08), 0 26.4px 55.9px rgba(0, 0, 0, 0.08)";

/** glass-search.tsx OPTICS, tint 0.74 and blur 3.5: the field as the docs draw it. */
const SEARCH_OPTICS: GlassOptics = {
  outlineColor: "#000000",
  outlineAlpha: 0.13,
  outlineWidth: 0.85,
  inner: 0.25,
  reflection: 0.25,
  caustic: 0.25,
  rim: 0.75,
  mirror: 0.25,
  saturation: 2,
  shadow: 1.74,
  shadowSoftness: 4.17,
  shadowOffset: 1.82,
  shadowFlush: true,
};
/** The kit picks white or black glass from the nearest painted ancestor, read only on resize: the theme decides it instead (and remounting on a theme switch re-reads everything else). */
const SEARCH_OPTICS_DARK: GlassOptics = { ...SEARCH_OPTICS, tintColor: "#000000" };
/** A widget's glass keeps the widget's own colour: no tint here, so its CSS `--glass-tint` decides. */
const FIELD_OPTICS: GlassOptics = { ...SEARCH_OPTICS };
SEARCH_OPTICS.tintColor = "#ffffff";
const SEARCH_TINT = 0.74;
const SEARCH_BLUR = 3.5;

// GlassLayer uses this backdrop to opt into the shared texture. Limit its
// fallback snapshot to the same canvas while the first frame is pending.
const BACKDROP = "[data-combined-home]";
const EXCEPT = "[data-combined-home] > :not([data-ambient-canvas])";

/**
 * `droplet`: the host's `data-glass-drop` children bud off its end as glass
 * droplets (`apart`) or melt back in (`merged`), as GlassSearch's layers do.
 * The search field lights where the pointer is; like GlassSearch it does
 * not swell (the droplets are its motion).
 */
/** The search field grows down into its results frame by frame: room for its tallest list, so
 *  its canvas grows in steps and its picture of the page is reused instead of retaken each frame. */
const SEARCH_SLACK = { y: 420, fixedWidth: true };

/** `field`: the search field's glass on a widget that never grows (no slack). */
/** `swell`: the card wobbles under the pointer as a widget that opens a panel does (the quote). */
export function TerminalGlass({ look = "card", hue, droplet, restHeight, swell = false }: { look?: "card" | "search" | "field"; hue?: string | null; droplet?: GlassDroplet; restHeight?: number; swell?: boolean }) {
  const enabled = useContext(TerminalGlassContext);
  const dark = useContext(TerminalGlassDark);
  const markerRef = useRef<HTMLSpanElement>(null);

  // Geometry is read by the visible GlassLayer. A second layout measurement
  // and React commit per card used to stall the Gardens switcher.
  useLayoutEffect(() => {
    const host = markerRef.current?.parentElement;
    if (!enabled || !host) return;
    host.setAttribute("data-glass-host", "");
    // The grid fades its canvas in directly on readiness, without installing
    // an observer and a timer on every card including the ones offscreen.
    if (host.parentElement?.hasAttribute("data-garden-grid")) {
      return () => host.removeAttribute("data-glass-host");
    }
    // When the glass first draws, the widget's own fill gives way to it over a
    // moment (combined-home.module.css), not from one frame to the next.
    let arriving = 0;
    const ready = new MutationObserver(() => {
      if (!host.hasAttribute("data-glass-ready") || arriving) return;
      host.setAttribute("data-glass-arriving", "");
      arriving = window.setTimeout(() => host.removeAttribute("data-glass-arriving"), 400);
    });
    ready.observe(host, { attributes: true, attributeFilter: ["data-glass-ready"] });
    return () => {
      ready.disconnect();
      window.clearTimeout(arriving);
      host.removeAttribute("data-glass-arriving");
      host.removeAttribute("data-glass-host");
    };
  }, [enabled]);

  // Over a light wallpaper clear glass leaves text on whatever shows through: like
  // Apple's light glass, it is frosted white (LIGHT_TINT, LIGHT_BLUR) and the text
  // takes solid label colours.
  useLayoutEffect(() => {
    const host = markerRef.current?.parentElement;
    if (!enabled || !host || dark || look !== "card") return;
    // Apple's light label colours (primary #1d1d1f, secondary #6e6e73), also for the
    // wallpaper-foreground variables the Terminal's widgets read.
    const soft = {
      "--ink-heading": "#1d1d1f", "--ink": "#1d1d1f", "--ink-muted": "#6e6e73",
      "--browser-wallpaper-foreground": "#1d1d1f", "--browser-wallpaper-muted": "#6e6e73", color: "#1d1d1f",
    };
    for (const [k, v] of Object.entries(soft)) host.style.setProperty(k, v);
    return () => { for (const k of Object.keys(soft)) host.style.removeProperty(k); };
  }, [enabled, dark, look]);
  const cardOptics = useMemo<GlassOptics>(() => ({
    ...CARD_OPTICS,
    // The kit's inner shading greys a light wallpaper's glass at the bevel.
    ...(dark ? {} : { inner: 0.25, fresnel: 0.6, tintColor: "#ffffff" }),
  }), [dark]);

  if (!enabled) return null;
  return (
    <>
      {look !== "card"
        ? <GlassLayer key={dark ? "dark" : "light"} material="clear" tint={SEARCH_TINT} blur={SEARCH_BLUR} swell={false} droplet={droplet} restHeight={restHeight} slack={look === "search" ? SEARCH_SLACK : undefined} optics={look === "field" ? FIELD_OPTICS : dark ? SEARCH_OPTICS_DARK : SEARCH_OPTICS} backdrop={BACKDROP} except={EXCEPT} />
        : <GlassLayer key={dark ? "dark" : "light"} material="clear" tint={dark ? 0 : LIGHT_TINT} blur={dark ? CARD_BLUR : LIGHT_BLUR} swell={swell} optics={cardOptics} backdrop={BACKDROP} except={EXCEPT} />}
      {/* A garden card's own colour as a line just inside its edge. */}
      {/* GlassCard's drop shadow (the library clears the host's own). */}
      <span ref={markerRef} aria-hidden className="pointer-events-none absolute inset-0 rounded-[inherit]"
        style={{ zIndex: -1, boxShadow: look === "card" ? CARD_SHADOW : undefined }} />
      {/* A garden card's own colour: a fine line just inside its edge and a soft glow in from it. */}
      {hue && <span aria-hidden className="pointer-events-none absolute inset-0 rounded-[inherit]"
        style={{ boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${hue} 60%, transparent), inset 0 0 14px color-mix(in srgb, ${hue} 35%, transparent)` }} />}
    </>
  );
}

/**
 * The kit's GlassButton (liquidglass.onemorethink.dev/docs/button): clear glass that swells
 * on hover with wobbly springs, grows when pressed and stretches after a pointer that drags it.
 * Over the ambient wallpaper it pictures only the wallpaper canvas, as the widgets do;
 * elsewhere it pictures the page. Light theme: frosted white, as the cards are.
 */
export function TerminalGlassButton({ tint, ...props }: GlassButtonProps) {
  const scene = useContext(TerminalGlassContext);
  const dark = useContext(TerminalGlassDark);
  const layer = useMemo(() => ({
    blur: dark ? CARD_BLUR : LIGHT_BLUR,
    ...(scene ? { backdrop: BACKDROP, except: EXCEPT } : {}),
  }), [scene, dark]);
  return <GlassButton size="sm" tint={tint ?? (dark ? 0.12 : LIGHT_TINT)} layer={layer} {...props} />;
}

/**
 * glass-tabs.tsx (GlassTabs, size md) on a solid track: the selection
 * slides as a glass lens that magnifies what it passes. GlassTabs takes its
 * radiogroup from @ui-sdk/react; this is the plain radiogroup GlassLens
 * documents instead (one tab stop, arrow keys move the selection).
 */
export function TerminalGlassTabs<T extends string>({ options, value, onValueChange, dark, label }: {
  options: readonly { value: T; label: ReactNode }[];
  value: T;
  onValueChange: (value: T) => void;
  dark: boolean;
  label: string;
}) {
  // The highlight responds in this input turn. Let React prepare the grid
  // concurrently, so a second pick can supersede an unfinished switch.
  const [shown, setShown] = useState(value);
  const [was, setWas] = useState(value);
  if (was !== value) { setWas(value); setShown(value); }
  const pick = (next: T) => {
    if (next === shown) return;
    setShown(next);
    startTransition(() => onValueChange(next));
  };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = options.findIndex(o => o.value === shown);
    const next = options[(at + step + options.length) % options.length];
    pick(next.value);
    event.currentTarget.querySelector<HTMLElement>(`[data-value="${next.value}"]`)?.focus();
  };
  // The lens takes its colour from the surface it sits on (its parent's
  // background): this wrapper is that surface, the track's own colour.
  return (
    <div className={`inline-flex rounded-full ${dark ? "bg-neutral-900" : "bg-neutral-200"}`}>
    <div role="radiogroup" aria-label={label} data-glass-host="" onKeyDown={move}
      className={`relative isolate inline-flex items-center gap-1 rounded-full p-1 ${dark ? "bg-neutral-900" : "bg-neutral-200"}`}>
      {/* No glow on landing: over the dark track it read as the pill changing colour. */}
      <GlassLens key={dark ? "dark" : "light"} value={shown} landingLight={false} />
      {options.map(o => {
        const selected = o.value === shown;
        return (
          <button key={o.value} type="button" role="radio" aria-checked={selected} data-value={o.value}
            tabIndex={selected ? 0 : -1} onClick={() => pick(o.value)}
            className={`relative inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold whitespace-nowrap transition-colors duration-200 outline-none select-none focus-visible:ring-2 focus-visible:ring-white/40 [[data-glass-moving]_&]:transition-none ${
              selected
                ? dark ? "text-white [[data-glass-traveling]_&]:text-neutral-400" : "text-neutral-900 [[data-glass-traveling]_&]:text-neutral-500"
                : dark ? "text-neutral-400 hover:text-white" : "text-neutral-500 hover:text-neutral-900"
            }`}>
            {/* Inline colour: the gardens section maps Tailwind's white to the wallpaper's text colour. */}
            {selected && <span aria-hidden data-glass-highlight=""
              className="absolute inset-0 rounded-full [[data-glass-moving]_&]:opacity-0" style={{ backgroundColor: dark ? "#404040" : "#ffffff" }} />}
            <span className="relative z-20">{o.label}</span>
          </button>
        );
      })}
    </div>
    </div>
  );
}

/** Enables TerminalGlass below it, and loads the library's CSS once. */
export function TerminalGlassProvider({ enabled, dark, children }: { enabled: boolean; dark: boolean; children: React.ReactNode }) {
  return (
    <TerminalGlassContext.Provider value={enabled}>
      <TerminalGlassDark.Provider value={dark}>
        {enabled && <GlassStyles />}
        {children}
      </TerminalGlassDark.Provider>
    </TerminalGlassContext.Provider>
  );
}
