import path from "node:path";

// Keep native authority comparisons in their canonical namespace, but launch
// third-party tools with the ordinary spelling of a validated filesystem path.
// Python packages such as PyCryptodome append '..' to __file__; Windows does
// not resolve those segments under the extended-length \\?\ namespace.
export function runtimeProcessPath(value, platform = process.platform) {
  if (platform !== "win32") return value;
  if (/^\\\\\?\\[a-z]:\\/iu.test(value)) return value.slice(4);
  if (/^\\\\\?\\UNC\\/iu.test(value)) return `\\\\${value.slice(8)}`;
  return value;
}

// Rust canonicalizes Windows paths to \\?\C:\... (or \\?\UNC\...), while
// Node's native realpath can return the equivalent unprefixed path. Both
// identity and containment checks must use the same spelling. This is lexical
// normalization only: callers still lstat/realpath to reject redirected paths.
function comparablePath(value, platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const resolved = paths.resolve(value);
  return platform === "win32"
    ? paths.toNamespacedPath(resolved).toLowerCase()
    : resolved;
}

export function sameRuntimePath(left, right, platform = process.platform) {
  return comparablePath(left, platform) === comparablePath(right, platform);
}

export function runtimePathWithin(root, candidate, platform = process.platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const relative = paths.relative(
    comparablePath(root, platform),
    comparablePath(candidate, platform),
  );
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative));
}

// A checkout groups components by purpose. Installed app-services, test
// fixtures and older checkouts keep their flat, manifest-defined names.
// Read the marker under the supplied application root, never the data root.
const layouts = new Map();

export function checkoutLayout(root) {
  const cached = layouts.get(root);
  if (cached) return cached;
  // Avoid making mutable application roots Next.js tracing inputs.
  const builtin = Reflect.get(process, "getBuiltinModule");
  const filesystem = builtin("node:fs");
  const paths = builtin("node:path");
  const file = paths.join(root, "scripts", "checkout-layout.json");
  if (!filesystem.existsSync(file)) return undefined;
  const result = JSON.parse(filesystem.readFileSync(file, "utf8"));
  for (const [name, group] of Object.entries(result)) {
    if (!/^[\w-]+$/.test(name) || !["services", "tools", "vendor"].includes(group)) {
      throw new Error("Invalid checkout component mapping");
    }
  }
  layouts.set(root, Object.freeze(result));
  return result;
}

export function componentRelative(root, relative) {
  const layout = checkoutLayout(root);
  if (!layout) return relative;
  const [first, ...rest] = relative.split(/[\\/]/);
  const name = first === "LoopX" ? "loopx" : first;
  return Object.hasOwn(layout, name) ? [layout[name], name, ...rest].join("/") : relative;
}

export function componentPath(root, relative, ...segments) {
  const paths = Reflect.get(process, "getBuiltinModule")("node:path");
  return paths.join(root, componentRelative(root, relative), ...segments);
}
