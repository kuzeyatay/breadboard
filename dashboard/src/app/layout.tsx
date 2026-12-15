import type { Metadata } from "next";
import localFont from "next/font/local";
import { Suspense } from "react";
import AmbientFrameGovernorRuntime from "@/app/components/ambient-frame-governor-runtime";
import AppThemeRuntime from "@/app/components/app-theme-runtime";
import EnterSubmitRuntime from "@/app/components/enter-submit-runtime";
import { UserIdleRuntime } from "@/app/components/effects/use-user-idle";
import AnchoredTabNavigationGuard from "@/app/components/anchored-tab-navigation-guard";
import AuthenticationSync from "@/app/components/authentication-sync";
import CurrentLocationAutoRefresh from "@/app/components/current-location-autorefresh";
import DesktopTitleBar from "@/app/components/desktop-title-bar";
import { chunkRecoveryScript } from "@/app/components/chunk-recovery";
import { friendlyFetchScript } from "@/lib/failure-explanations";
import { interactionHydrationBootstrapScript } from "@/app/components/interaction-hydration-bridge";
import { bootWallpaperImage, bootWallpaperKey } from "@/lib/terminal-boot-wallpaper";
import { randomAmbientPalette, RANDOM_AMBIENT_PERIOD_MS } from "@/lib/random-ambient-palette";
import InteractionHydrationGate from "@/app/components/interaction-hydration-gate";
import NavigationProgress from "@/app/components/navigation-progress";
import PageRefresh from "@/app/components/page-refresh";
import NavigationTrail from "@/app/components/navigation-trail";
import PdfSaveStatus from "@/app/components/pdf-save-status";
import RecallAutoStart from "@/app/components/recall-autostart";
import ChatgptWebTabAgent from "@/app/components/chatgpt-web-tab-agent";
import ClapListenerProvider from "@/app/components/clap-listener-provider";
import VoiceAssistantBrowserHost from "@/app/components/voice-assistant-browser-host";
import InitiativeCallReceiver from "@/app/components/initiative-call-receiver";
import "./globals.css";
import "katex/dist/katex.min.css";

// Keep startup/rebuilds independent of Google Fonts availability.
const sourceSans = localFont({
  src: "./fonts/sourcesans3/SourceSans3[wght].woff2",
  variable: "--font-source-sans",
  weight: "200 900",
  style: "normal",
  display: "swap",
});

const schibsted = localFont({
  src: "./fonts/schibstedgrotesk/SchibstedGrotesk[wght].woff2",
  variable: "--font-schibsted",
  weight: "400 900",
  style: "normal",
  display: "swap",
});

const ibmPlexMono = localFont({
  src: [
    { path: "./fonts/ibmplexmono/IBMPlexMono-Regular.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibmplexmono/IBMPlexMono-Medium.woff2", weight: "500", style: "normal" },
    { path: "./fonts/ibmplexmono/IBMPlexMono-SemiBold.woff2", weight: "600", style: "normal" },
    { path: "./fonts/ibmplexmono/IBMPlexMono-Bold.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-ibm-plex-mono",
  preload: false,
  display: "swap",
  adjustFontFallback: false,
});

/**
 * Choose the theme before the first paint.
 *
 * The desktop dashboard is served from a loopback port that can change between
 * launches, so a new launch can have a fresh origin and therefore no
 * localStorage yet—or can reuse a port whose origin contains an older choice.
 * The shell appends its durable, last-active theme to the launch URL, so that
 * value is authoritative when present and seeds the origin before first paint.
 * In-page theme changes keep the launch URL current for renderer-only reloads.
 */
const themeInitializationScript = `(()=>{const key="breadboard:theme";const launch=new URLSearchParams(location.search).get("theme");let theme=launch==="dark"||launch==="light"?launch:null;if(!theme){try{const stored=localStorage.getItem(key);if(stored==="dark"||stored==="light")theme=stored}catch{}}if(theme){try{localStorage.setItem(key,theme)}catch{}document.documentElement.dataset.theme=theme}})()`;

/** The Terminal's wallpaper as it last looked, in now's colours (lib/terminal-boot-wallpaper.ts), painted before the first frame. */
const terminalWallpaperScript = `(()=>{try{const d=document.documentElement,t=d.dataset.theme;if(!t)return;const u=(${bootWallpaperImage})(localStorage.getItem(${JSON.stringify(bootWallpaperKey(""))}+t),Date.now(),t==="dark",${randomAmbientPalette},${RANDOM_AMBIENT_PERIOD_MS});if(u){d.style.setProperty("--bb-boot-wallpaper",'url("'+u+'")');d.dataset.bootWallpaper=""}}catch{}})()`;

/**
 * Electron's preload exposes `window.breadboardDesktop` before any page script
 * runs, so the desktop flag belongs here rather than in a client effect. It has
 * to be set before the first paint: the native caption buttons are painted by
 * the window itself from the moment it loads, while the 32px strip that reserves
 * room for them — and the `calc(100vh - …)` height on every page shell — only
 * exists once this attribute does. Setting it after hydration made the whole app
 * shove down a row a few frames into every refresh.
 */
const desktopChromeScript = `try{if("breadboardDesktop" in window)document.documentElement.dataset.breadboardDesktop="true"}catch{}`;

export const metadata: Metadata = {
  title: "breadboard",
  description: "breadboard — your personal knowledge garden",
  icons: {
    icon: [
      { url: "/breadboard-favicon-20260426.ico", sizes: "any" },
      { url: "/breadboard-icon-20260426.png", type: "image/png", sizes: "512x512" },
    ],
    apple: [
      {
        url: "/breadboard-apple-icon-20260426.png",
        sizes: "180x180",
        type: "image/png",
      },
    ],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      data-breadboard-startup="loading"
      className={`${sourceSans.variable} ${schibsted.variable} ${ibmPlexMono.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitializationScript }} />
        <script dangerouslySetInnerHTML={{ __html: terminalWallpaperScript }} />
        <script dangerouslySetInnerHTML={{ __html: desktopChromeScript }} />
        <script dangerouslySetInnerHTML={{ __html: chunkRecoveryScript }} />
        <script dangerouslySetInnerHTML={{ __html: friendlyFetchScript }} />
        <script dangerouslySetInnerHTML={{ __html: interactionHydrationBootstrapScript }} />
      </head>
      <body className="min-h-full flex flex-col">
        <AppThemeRuntime />
        <EnterSubmitRuntime />
        <UserIdleRuntime />
        <AmbientFrameGovernorRuntime />
        <AuthenticationSync />
        <AnchoredTabNavigationGuard />
        <CurrentLocationAutoRefresh />
        <RecallAutoStart />
        <ChatgptWebTabAgent />
        <DesktopTitleBar />
        <PageRefresh />
        <PdfSaveStatus />
        <Suspense fallback={null}>
          <NavigationProgress />
          <NavigationTrail />
          <ClapListenerProvider />
          <VoiceAssistantBrowserHost />
          <InitiativeCallReceiver />
        </Suspense>
        <InteractionHydrationGate>{children}</InteractionHydrationGate>
      </body>
    </html>
  );
}
