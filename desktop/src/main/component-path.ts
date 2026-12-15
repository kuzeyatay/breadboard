import fs from "node:fs";
import path from "node:path";

// Electron main is compiled to CommonJS. Read the same checkout-only marker
// as the dashboard and preserve flat names under installed app-services.
const layouts = new Map<string, Record<string, string>>();

export function componentPath(root: string, name: string, ...parts: string[]): string {
  let layout = layouts.get(root);
  if (!layout) {
    const marker = path.join(root, "scripts", "checkout-layout.json");
    if (!fs.existsSync(marker)) return path.join(root, name, ...parts);
    layout = JSON.parse(fs.readFileSync(marker, "utf8")) as Record<string, string>;
    layouts.set(root, layout);
  }
  if (!Object.hasOwn(layout, name)) return path.join(root, name, ...parts);
  const group = layout[name];
  if (!group || !["vendor", "services", "tools"].includes(group)) throw new Error("Invalid component group");
  return path.join(root, group, name, ...parts);
}
