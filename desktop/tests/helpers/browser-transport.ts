import * as path from "node:path";

interface FixtureBuild {
  onLoad(options: { filter: RegExp }, load: (args: { path: string }) =>
    { contents: string; loader: "js" } | undefined): void;
}

/** Exercise the real transport, default prompts and catalog. These signed-out
 * tests have no database. Fail immediately if a prompt tries to access one.
 * The Dashboard native SQLite binary is built for Node rather than Electron.
 */
export async function buildBrowserTransport(desktop: string, dir: string, env: NodeJS.ProcessEnv) {
  const dashboard = path.resolve(desktop, "../dashboard");
  const database = path.join(dashboard, "src", "lib", "db.ts");
  env.BREADBOARD_REPO_ROOT = path.dirname(dashboard);
  env.BREADBOARD_DATA_DIR = path.join(dir, "data");
  const esbuild = require(require.resolve("esbuild", { paths: [dashboard] }));
  try {
    await esbuild.build({
      entryPoints: [path.join(dashboard, "src/lib/hermes/browser-terminal-context.ts")],
      bundle: true, platform: "node", format: "cjs", outfile: path.join(dir, "transport.cjs"),
      plugins: [{
        name: "signed-out-prompt-store",
        setup(build: FixtureBuild) {
          build.onLoad({ filter: /[/\\]db\.ts$/ }, args => {
            if (path.resolve(args.path) !== database) return;
            return {
              contents: 'export default new Proxy({}, { get() { throw new Error("Unexpected profile database read in the browser fixture"); } });',
              loader: "js",
            };
          });
        },
      }],
    });
  } finally {
    await esbuild.stop();
  }
}
