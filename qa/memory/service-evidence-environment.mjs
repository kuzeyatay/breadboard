import fs from "node:fs";
import path from "node:path";
import baseKeys from "../electron/base-environment-keys.json" with { type: "json" };

/** Some packaged helpers use OS profile folders independently of Electron's
 * user-data override. Give the app and every service a private home and temp. */
export function isolatedServiceEvidenceEnvironment(root, source = process.env) {
  const env = {};
  const sourceKeys = new Map(Object.entries(source).map(([key, value]) => [key.toUpperCase(), value]));
  for (const key of baseKeys) {
    if (key === "CI" || key === "Path") continue;
    const value = source[key] ?? sourceKeys.get(key.toUpperCase());
    if (value) env[key] = value;
  }
  const home = path.join(root, "home");
  const roaming = path.join(home, "AppData", "Roaming");
  const local = path.join(home, "AppData", "Local");
  const temp = path.join(root, "tmp");
  for (const folder of [roaming, local, temp]) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    env.HOMEDRIVE = path.parse(home).root.replace(/\\$/, "");
    env.HOMEPATH = home.slice(env.HOMEDRIVE.length);
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
  };
}
