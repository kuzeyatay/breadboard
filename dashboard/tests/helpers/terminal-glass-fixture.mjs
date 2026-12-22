import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");

// Exercise the same production components in the pixel tests and the Electron trace.
export async function buildTerminalGlassFixture({ gardenContents = false, painterSource } = {}) {
  const bundle = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
      import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
      import NavbarPath from "./src/app/components/navbar-path";
      import PageRefresh from "./src/app/components/page-refresh";
      import NavigationProgress from "./src/app/components/navigation-progress";
      import Background from "./src/app/components/spotify-ambient-background";
      import AmbientCanvas from "./src/app/components/ambient-canvas";
      import Clock from "./src/app/components/ambient-frame-governor-runtime";
      import { TerminalGlass, TerminalGlassProvider, TerminalGlassTabs } from "./src/app/new-tab/terminal-glass";
      import styles from "./src/app/new-tab/combined-home.module.css";

      const gardenContents = ${gardenContents};
      function App() {
        const [view, setView] = useState("mine");
        const dark = document.documentElement.dataset.theme !== "light";
        const [revision, setRevision] = useState(0);
        const router = { refresh() {
          React.startTransition(async () => {
            await new Promise(resolve => { window.completeRefresh = resolve; });
            setRevision(value => value + 1);
          });
        }};
        return <AppRouterContext.Provider value={router}><PathnameContext.Provider value="/terminal">
          <SearchParamsContext.Provider value={new URLSearchParams()}>
          <PageRefresh/><NavigationProgress/><Clock/>
          <TerminalGlassProvider enabled dark={dark}>
            <main data-combined-home="" data-wallpaper-ready={gardenContents || undefined}
              data-wallpaper-tone={gardenContents ? (dark ? "dark" : "light") : undefined}
              className={styles.surface + " browser-home-widget-surface"}>
              <div className={styles.backdrop + " browser-start-page"} data-spotify-ambient="true">
                <Background theme={dark ? "dark" : "light"} randomColors/>
              </div>
              <div className={styles.rings + " browser-start-page"} data-terminal-rings=""/>
              <AmbientCanvas/>
              <nav className="breadboard-flower-navbar"><NavbarPath/></nav>
              <div id="probe"><TerminalGlass/></div>
              <TerminalGlassTabs label="Gardens" dark={dark} value={view} onValueChange={setView}
                options={[{ value: "mine", label: "My gardens" }, { value: "public", label: "Public gardens" }]}/>
              <div data-garden-grid="" data-view={view} data-revision={revision} className={gardenContents ? styles.gardens : undefined}>
                {Array.from({ length: 20 }, (_, i) =>
                  <div key={view+i} className="dashboard-garden-card">
                    {gardenContents && i === 0 ? <>
                      <TerminalGlass hue="#66caf4"/>
                      <strong className="dashboard-garden-card-content">Field notes</strong>
                      <div className="dashboard-garden-card-content"><button className="bb-garden-card-action">Explore</button></div>
                    </> : <><TerminalGlass/>{view} {i}</>}
                  </div>)}
              </div>
            </main>
          </TerminalGlassProvider>
          </SearchParamsContext.Provider>
        </PathnameContext.Provider></AppRouterContext.Provider>;
      }
      createRoot(document.getElementById("root")).render(<App/>);
    ` },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", outfile: "terminal.js",
    // Load only the old painter. Both arms use the same styles, engine and dependencies.
    plugins: painterSource === undefined ? [] : [{ name: "control-painter", setup(build) {
      build.onLoad({ filter: /[\\/]ambient-canvas\.tsx$/ }, args => ({
        contents: painterSource, loader: "tsx", resolveDir: path.dirname(args.path),
      }));
    } }],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const css = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8").replace(/^@(?:import|source).*$/gm, "")
    + bundle.outputFiles.find(file => file.path.endsWith(".css")).text + `
    .bb-nav-progress { height: 4px; }
    #probe { position: absolute; isolation: isolate; top: 222px; left: 22%; width: 56%; height: 160px; border-radius: 22px; }
    [role=radiogroup] { display: inline-flex; position: relative; margin: 110px auto 212px; }
    [role=radio] { position: relative; padding: 8px; }
    [data-glass-highlight] { position: absolute; inset: 0; border-radius: 20px; }
    [data-garden-grid] { display: grid; grid-template-columns: repeat(4, 1fr); grid-auto-rows: 140px; gap: 12px; }
    .dashboard-garden-card { position: relative; isolation: isolate; border-radius: 18px; }
    .dashboard-garden-card:has(> strong) { display: flex; flex-direction: column; justify-content: space-evenly; align-items: center; }
    .dashboard-garden-card > span[aria-hidden] { position: absolute; inset: 0; pointer-events: none; }
    .dashboard-garden-card-content { font: bold 18px/1.5 sans-serif; }
    `;
  const js = bundle.outputFiles.find(file => file.path.endsWith(".js")).text;
  return { css, js };
}
