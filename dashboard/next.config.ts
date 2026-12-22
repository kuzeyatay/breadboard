import type { NextConfig } from "next";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { livekitRuntimeTraceIncludes } from "./scripts/livekit-runtime-packages.mjs";

const desktopBuild = process.env.BREADBOARD_DESKTOP_BUILD === "1";
// The Node heap setting does not bound Turbopack's native allocations.
// Leave ordinary builds unchanged. On constrained build hosts the compiler
// can evict work earlier to aim for the specified target in bytes.
const turboMemoryMb = desktopBuild ? process.env.BREADBOARD_TURBOPACK_MEMORY_MB?.trim() : undefined;
if (turboMemoryMb && (!/^\d+$/.test(turboMemoryMb) || Number(turboMemoryMb) < 1024 ||
    !Number.isSafeInteger(Number(turboMemoryMb) * 1024 * 1024))) {
  throw new Error("BREADBOARD_TURBOPACK_MEMORY_MB must be a whole number of MiB, at least 1024");
}
// Next may evaluate this config after its CLI has moved process.cwd() to the
// surrounding workspace. Derive the project boundary from the config itself;
// otherwise Turbopack and PostCSS resolve dashboard packages from the repo
// root and a failed import can retain an ever-growing compiler graph.
const bundlerRoot = path.dirname(fileURLToPath(import.meta.url));

// Mutable data, local secrets, and build state must never be traced into a
// (standalone) build: the desktop package would otherwise ship a snapshot of
// the developer's database and env files as read-only program resources.
// Routes that only touch the garden content folder must not drag the project
// tree into the standalone trace.
const gardenAssetRouteExcludes = [
  '.claudeignore',
  '.env.local',
  '.gitignore',
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'db/**',
  'database/**',
  'eslint.config.mjs',
  'next.config.ts',
  'package-lock.json',
  'package.json',
  'postcss.config.mjs',
  'public/**',
  'src/**',
  'tsconfig.json',
  'tsconfig.tsbuildinfo',
];

// Native pieces tracing cannot follow, shipped for every route:
// - sharp's libvips DLLs load through the Windows loader, not require().
// - pdf-parse/pdfjs load @napi-rs/canvas from inside an externalized package
//   to polyfill DOMMatrix; without it every PDF fails with "DOMMatrix is not
//   defined" on installed copies while development works. Its Skia binary
//   also reads icudtl.dat beside it.
const sharpNativeTraceIncludes = [
  'node_modules/@img/sharp-win32-x64/**/*',
  'node_modules/@napi-rs/canvas/**/*',
  'node_modules/@napi-rs/canvas-win32-x64-msvc/**/*',
];

const quartzReaderFiles = [
  'src/lib/{quartz-read-worker,cluster-markdown-files,external-runtime-filesystem,external-runtime-path,garden-directory,learning-garden}.ts',
  'src/lib/generated/quartz-reader.mjs',
];

const dataTraceExcludes = [
  // Top-level project metadata, local state, and ad-hoc operator files are not
  // standalone program inputs. Keep package.json: Node uses it for module
  // resolution in the generated standalone tree.
  ".claudeignore",
  ".gitignore",
  ".env*",
  "*.md",
  "*.log",
  "*.txt",
  ".tmp-*",
  "tmp-*",
  "*.db",
  "*.db-shm",
  "*.db-wal",
  "*.sqlite",
  "*.sqlite-shm",
  "*.sqlite-wal",
  "*.sqlite3",
  "*.sqlite3-shm",
  "*.sqlite3-wal",
  "*.key",
  "*.pem",
  "*.p12",
  "*.pfx",
  "*.mp4",
  "*.mov",
  "*.mkv",
  "*.webm",
  "*.avi",
  "*.mp3",
  "*.wav",
  "*.m4a",
  "*.ogg",
  "*.flac",
  "*.lock",
  "*.tsbuildinfo",
  "package-lock.json",
  "eslint.config.mjs",
  "next-env.d.ts",
  "next.config.ts",
  "postcss.config.mjs",
  "tsconfig*",

  // Mutable/runtime-owned and build-only trees. Runtime routes reach these
  // through the opaque filesystem boundary and the desktop supervisor stages
  // any reviewed program dependency separately.
  ".claude/**",
  ".runtime/**",
  ".vercel/**",
  "artifacts/**",
  "cad-projects/**",
  "chat-documents/**",
  "chat-videos/**",
  "database/**",
  "db/**",
  "goal-mode/**",
  "hyperframes-cli/**",
  "hyperframes-browser/**",
  "hyperframes-runs/**",
  "install-speech.mjs",
  "loopx-goals/**",
  "openmaic-data/**",
  "openscience-cli/**",
  "openscience-state/**",
  "openscience-workspace/**",
  "openwork-runtime/**",
  "runtime/**",
  "runtime-v2/**",
  "openwork-state/**",
  "openwork-workspace/**",
  "postiz/**",
  "video-use/**",
  "undefined/**",
  "tests/**",
  "test-results/**",
  "output/**",
  "neumorphic-before/**",
  "neumorphic-after/**",
  "scripts/**",

  // Office sessions fork these hosts from the checkout or the explicitly
  // staged desktop resources. Route traces must not copy a partial host.
  "genoffice-host/**",
  "genoffice-host-src/**",

  // Printer provenance belongs with the supervised LAN adapter. Packaging
  // copies this directory explicitly in prepare-app-resources.mjs; dynamic
  // filesystem traces must not pull it into unrelated dashboard routes.
  "third-party/bambu-printer-mcp/**",

  // Stale build dirs only. Do not replace these with `.next*/**`: the active
  // desktop distDir (.next-desktop) must remain traceable for server chunks.
  ".next/**",
  ".next-dev/**",
  ".next-qa-hot/**",
  ".next-memory-*/**",
  ".next-production*/**",
  ".next-stale-*/**",

  // These packages belong only to disposable compiler/renderer workers and
  // are staged from reviewed closures after Next completes its trace.
  "**/node_modules/@embedpdf/pdfium",
  "**/node_modules/@embedpdf/pdfium/**",
  "**/node_modules/@esbuild",
  "**/node_modules/@esbuild/**",
  "**/node_modules/esbuild",
  "**/node_modules/esbuild/**",
  "**/node_modules/three",
  "**/node_modules/three/**",
  "**/node_modules/typescript",
  "**/node_modules/typescript/**",
];

const nextConfig: NextConfig = {
  // Desktop packaging builds a self-contained server (node server.js) that the
  // Electron supervisor runs with a bundled Node runtime. Opt-in via env so
  // normal `next build`/`next start` development flows are unchanged.
  ...(desktopBuild ? { output: "standalone" as const } : {}),
  // Allows CI/local validation to build beside a running Windows dev server,
  // whose OneDrive-backed `.next` tree may contain locked reparse points.
  distDir: process.env.BREADBOARD_NEXT_DIST_DIR?.trim() || ".next",
  ...(desktopBuild
    ? { typescript: { tsconfigPath: "tsconfig.desktop.json" } }
    : {}),
  devIndicators: false,
  // Webpack can retire inactive entries; keeping only the immediately active
  // route prevents a long desktop browsing session from retaining the whole
  // application graph. This is deliberately short because the dashboard is a
  // single-window application, not a many-tab web development workspace.
  onDemandEntries: {
    maxInactiveAge: 30_000,
    pagesBufferLength: 1,
  },
  experimental: {
    ...(turboMemoryMb ? { turbopackMemoryLimit: Number(turboMemoryMb) * 1024 * 1024 } : {}),
    // Each page-data worker loads the dashboard server modules into its own heap.
    ...(desktopBuild && process.platform === "win32"
      ? { cpus: Math.min(2, availableParallelism()) }
      : {}),
    // Next documents this as a low-risk reduction in webpack's peak memory.
    // The custom webpack hook below is deterministic and is reloaded inside
    // every worker, so each server/edge/client compiler can exit and return its
    // graph before the next compiler starts.
    webpackBuildWorker: true,
    webpackMemoryOptimizations: true,
    // Do not eagerly retain every route graph in the long-running hot server.
    preloadEntriesOnStart: false,
    // Next 16 enables Turbopack's persistent development cache by default.
    // Breadboard Hot is supervised and uses Webpack, but keep direct `next
    // dev` fallback runs from memory-mapping/restoring multi-hundred-MB SST
    // compiler snapshots from an earlier session.
    turbopackFileSystemCacheForDev: false,
    // Scope hoisting merges modules that are always loaded together and names
    // the merged module after one of them. Two routes (deep-research/runs and
    // music-producer/runs) each merged conversations/agent-context.ts with
    // their own modules, both results were named after that file, and the
    // production build died with "Two or more assets with different content
    // were emitted to the same output path" (2026-12-04, Next 16.2.3).
    // Unmerged modules keep their own names, so the collision cannot happen.
    turbopackScopeHoisting: false,
  },
  // PDFKit reads its built-in AFM fonts and ICC profile relative to its own
  // package directory at runtime. Keep it external so Next does not relocate
  // the code into a server chunk while leaving those assets in node_modules.
  // @firecrawl/anydoc loads a platform-specific .node binary through its own
  // index.js, which the bundler cannot follow — keep it external so the require
  // happens at runtime against node_modules.
  serverExternalPackages: [
    '@livekit/agents',
    '@livekit/rtc-node',
    '@livekit/local-inference',
    '@firecrawl/anydoc',
    'better-sqlite3',
    'pdf-parse',
    'pdfjs-dist',
    'pdfkit',
    'shazamio-core',
  ],
  outputFileTracingExcludes: {
    // Never trace mutable data or local secrets into a (standalone) build:
    // the desktop package would otherwise ship a snapshot of the developer's
    // database and env files as read-only program resources.
    '/*': dataTraceExcludes,
    '/**': dataTraceExcludes,
    // Next matches server exclusions anywhere within relative and absolute
    // paths. Anchor project directories to keep dependencies such as
    // next/dist/build/output and @edge-runtime/cookies in the server trace.
    'next-server': dataTraceExcludes.flatMap(pattern => {
      if (pattern.endsWith('/**') && !pattern.startsWith('**/')) {
        return ['(?<![\\s\\S])' + pattern, bundlerRoot.replaceAll('\\', '/') + '/' + pattern];
      }
      // Next uses picomatch with contains:true. Even "*.db" can therefore
      // remove a generated module such as "...__0.dbm2b._.js". Exempt only
      // the Turbopack chunk suffix from these extension matches. Keep the
      // existing checks on directories, credentials, backups and sidecars.
      if (pattern.startsWith('*.')) return [pattern + '(?!*[.]_[.]js(?![\\s\\S]))'];
      return [pattern];
    }),
    '/api/markdown-images': gardenAssetRouteExcludes,
    '/api/markdown-videos': gardenAssetRouteExcludes,
  },
  outputFileTracingIncludes: {
    '/api/**': ['src/lib/semantic-lexical{,-worker}.ts', 'src/lib/semantic-vectors.ts', 'src/lib/semantic-fill-reads.ts',
      'src/lib/semantic-graph-read.ts', 'src/lib/semantic-index-{store,worker}.ts'],
    '/api/documents/\\[slug\\]': quartzReaderFiles,
    '/api/folders': quartzReaderFiles,
    '/api/hermes/tools/workspace': [
      'src/lib/hermes/workspace-{files,read-worker}.ts',
      'src/lib/external-runtime-{filesystem,path}.ts',
    ],
    // /api/profile/brain-graph forks scripts/brain-graph-read-worker.mjs. Do
    // not trace it here: dashboard/scripts is outside the trace-safety roots,
    // and desktop/scripts/prepare-app-resources.mjs stages that worker (with
    // its import hook) beside the standalone server, like the Learn worker.
    '/api/new-tab/search': [
      'src/lib/breadboard-search{,-index,-server,-worker}.ts',
      'src/lib/{external-runtime-filesystem,external-runtime-path,garden-directory,learning-garden}.ts',
      'src/lib/buzz/{bread,mentions,store}.ts',
      'src/lib/bots/mentions.ts',
      'node_modules/yaml/**/*',
    ],
    // sharp's .node loads libvips through the Windows loader, which tracing
    // cannot see: the standalone build shipped the .node without its DLLs and
    // every route importing sharp (creating or opening a garden) failed with
    // ERR_DLOPEN_FAILED on installed copies.
    '/*': sharpNativeTraceIncludes,
    '/**': sharpNativeTraceIncludes,
    '/api/speech/livekit': livekitRuntimeTraceIncludes(bundlerRoot),
    '/api/anydoc/status': [
      'node_modules/@firecrawl/anydoc/**/*',
      'node_modules/@firecrawl/anydoc-win32-x64-msvc/**/*',
    ],
    '/api/hermes/tools/to-markdown': [
      'node_modules/@firecrawl/anydoc/**/*',
      'node_modules/@firecrawl/anydoc-win32-x64-msvc/**/*',
    ],
    '/api/pdfjs/\\[\\.\\.\\.path\\]': [
      'node_modules/pdfjs-dist/legacy/build/pdf.mjs',
      'node_modules/pdfjs-dist/legacy/build/pdf.min.mjs',
      'node_modules/pdfjs-dist/legacy/build/pdf.mjs.map',
      'node_modules/pdfjs-dist/legacy/build/pdf.sandbox.mjs',
      'node_modules/pdfjs-dist/legacy/build/pdf.sandbox.mjs.map',
      'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs',
      'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs',
      'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs.map',
      'node_modules/pdfjs-dist/legacy/web/pdf_viewer.css',
      'node_modules/pdfjs-dist/legacy/web/pdf_viewer.mjs',
      'node_modules/pdfjs-dist/legacy/web/pdf_viewer.mjs.map',
      'node_modules/pdfjs-dist/legacy/web/images/**/*',
    ],
    '/api/music-recognition/recognize': [
      'node_modules/shazamio-core/**/*',
    ],
    '/api/hermes/tools/music-recognition': [
      'node_modules/shazamio-core/**/*',
    ],
  },
  outputFileTracingRoot: bundlerRoot,
  turbopack: {
    // Next 16 requires the standalone tracing root and Turbopack root to be
    // identical. Keep both at the dashboard boundary: static shared assets are
    // provisioned beside the installed app and all mutable/service-owned paths
    // cross the opaque runtime filesystem boundary instead of entering either
    // the Rust graph or the deployment trace.
    root: bundlerRoot,
    resolveAlias: {
      // Turbopack does not implement Windows absolute-path imports. Aliases are
      // resolved from the Next project directory, so keep local targets
      // project-relative and reserve absolute paths for webpack below.
      'breadboard-learn-status-runtime': process.env.NODE_ENV === 'production'
        ? './src/lib/learn-status-runtime.production.ts'
        : './src/lib/learn-status-runtime.dev.ts',
      'breadboard-learn-operation-runtime': process.env.NODE_ENV === 'production'
        ? './src/lib/learn-operation-runtime.production.ts'
        : './src/lib/learn-operation-runtime.dev.ts',
      '@genoffice/docx-engine': './src/vendor/genoffice/docx-engine/src/index.ts',
      '@genoffice/font-metrics': './src/vendor/genoffice/font-metrics/src/index.ts',
      '@genoffice/i18n': './src/vendor/genoffice/i18n/src/index.ts',
      '@genoffice/pdf2docx': './src/vendor/genoffice/pdf2docx/src/index.ts',
      '@genoffice/pptx-engine/background-promote': './src/vendor/genoffice/pptx-engine/src/background-promote.ts',
      '@genoffice/pptx-engine/identity': './src/vendor/genoffice/pptx-engine/src/identity.ts',
      '@genoffice/pptx-engine/table-grid': './src/vendor/genoffice/pptx-engine/src/table-grid.ts',
      '@genoffice/pptx-engine': './src/vendor/genoffice/pptx-engine/src/index.ts',
      '@genoffice/pptx-render/preset-geometry': './src/vendor/genoffice/pptx-render/src/preset-geometry.ts',
      '@genoffice/pptx-render': './src/vendor/genoffice/pptx-render/src/index.ts',
      '@genoffice/ui': './src/vendor/genoffice/ui/src/index.ts',
      'pdf-parse': 'pdf-parse/dist/pdf-parse/cjs/index.cjs',
    },
  },
  webpack: (config, { dev, isServer, nextRuntime }) => {
    // Next's webpack filesystem cache does not consistently include tsconfig's
    // path mappings in its build dependencies. A removed mapping can otherwise
    // keep resolving to its old file across a full `next dev` restart. Treat the
    // resolver configuration as a cache input so runtime aliases cannot revive
    // a stale, fail-closed implementation.
    if (
      config.cache &&
      typeof config.cache === 'object' &&
      config.cache.type === 'filesystem'
    ) {
      const buildDependencies = config.cache.buildDependencies ?? {};
      config.cache.buildDependencies = {
        ...buildDependencies,
        config: Array.from(
          new Set([
            ...(buildDependencies.config ?? []),
            path.resolve(process.cwd(), 'tsconfig.json'),
          ]),
        ),
      };
    }
    config.resolve.alias = {
      ...config.resolve.alias,
      'breadboard-learn-status-runtime$': path.resolve(
        process.cwd(),
        'src/lib',
        dev ? 'learn-status-runtime.dev.ts' : 'learn-status-runtime.production.ts',
      ),
      'breadboard-learn-operation-runtime$': path.resolve(
        process.cwd(),
        'src/lib',
        dev ? 'learn-operation-runtime.dev.ts' : 'learn-operation-runtime.production.ts',
      ),
      '@genoffice/docx-engine': path.resolve(process.cwd(), 'src/vendor/genoffice/docx-engine/src/index.ts'),
      '@genoffice/font-metrics': path.resolve(process.cwd(), 'src/vendor/genoffice/font-metrics/src/index.ts'),
      '@genoffice/i18n': path.resolve(process.cwd(), 'src/vendor/genoffice/i18n/src/index.ts'),
      '@genoffice/pdf2docx': path.resolve(process.cwd(), 'src/vendor/genoffice/pdf2docx/src/index.ts'),
      '@genoffice/pptx-engine/background-promote': path.resolve(process.cwd(), 'src/vendor/genoffice/pptx-engine/src/background-promote.ts'),
      '@genoffice/pptx-engine/identity': path.resolve(process.cwd(), 'src/vendor/genoffice/pptx-engine/src/identity.ts'),
      '@genoffice/pptx-engine/table-grid': path.resolve(process.cwd(), 'src/vendor/genoffice/pptx-engine/src/table-grid.ts'),
      '@genoffice/pptx-engine': path.resolve(process.cwd(), 'src/vendor/genoffice/pptx-engine/src/index.ts'),
      '@genoffice/pptx-render/preset-geometry': path.resolve(process.cwd(), 'src/vendor/genoffice/pptx-render/src/preset-geometry.ts'),
      '@genoffice/pptx-render': path.resolve(process.cwd(), 'src/vendor/genoffice/pptx-render/src/index.ts'),
      '@genoffice/ui': path.resolve(process.cwd(), 'src/vendor/genoffice/ui/src/index.ts'),
      'pdf-parse': 'pdf-parse/dist/pdf-parse/cjs/index.cjs',
    };
    // `serverExternalPackages` is not sufficient on its own for the packages
    // below. `pdf-parse` is aliased to its Node CJS entry so server routes do
    // not select the browser export; without an explicit external, webpack
    // follows that alias and tries to parse pdf.js's WASM binary as JavaScript.
    //
    if (isServer && nextRuntime !== 'edge') {
      const existing = Array.isArray(config.externals)
        ? config.externals
        : [config.externals].filter(Boolean);
      config.externals = [
        (
          { request }: { request?: string },
          callback: (error?: unknown, result?: string) => void,
        ) =>
          request === 'pdf-parse' || request === 'pdfjs-dist/legacy/build/pdf.mjs'
            ? callback(undefined, `commonjs ${request}`)
            : callback(),
        ...existing,
      ];
    }
    return config;
  },
};

export default nextConfig;
