# img-fx 0.5.1

The upstream fragment shader selects between 26 effects using a uniform. On
Windows ANGLE, compiling that entire shader stalled the renderer and could lose
the WebGL context. A plain WebGL/WebGL2 rendering probe succeeded on the same
machine; the image reveal stalled with both hardware and SwiftShader rendering.

The patch specializes the shader using a Three.js material define for the active
effect. Changing presets updates the define and invalidates the material, so
Three.js caches a program for each selected effect. The effect formulas, colors,
reveal animation and context-loss handling remain upstream implementations.
Both the ESM and CommonJS bundles are patched.

The DPR setter also accepts values down to 0.25. Breadboard uses 0.5 for the
pixel mosaic so full-width image cards can animate on software WebGL within
the reveal deadline. This only reduces the shader framebuffer; the separate
image-reveal canvas keeps its original display resolution.

`npm install` / `npm ci` apply the patch through `postinstall`. A failed patch
fails installation so an img-fx upgrade cannot silently restore the shader stall.
Recheck the patch when upgrading img-fx.

# @openuidev/lang-core 1.2.0

Interactive answers (OpenUI views) are evaluated by lang-core. Upstream inlines
each statement's expression at every place that reads it and evaluates an
`@Each` template once per item, with no caching. A view whose statements read
each other inside loops therefore costs a power of its sample count: a saved
Explore view with 801-sample curves took 139 s per render (and again on every
slider move) and froze both the Quartz tab and the garden workspace that
opened the chat.

The patch makes three changes:

- `resolveRef` marks a statement's materialized expression when it is closed
  (it met no unresolved ref, so it reads only state, queries and its own loop
  variables).
- `evaluateRoot` opens a cache for its pass, and `evaluate` computes a marked
  expression once per pass. State and query results are fixed during a pass;
  an `extraScope` (`$value` while a reactive binding is set) bypasses the cache.
- `substituteRef` keeps every subtree that does not mention the loop variable
  as the same object, so shared statements stay recognisable and a template is
  no longer copied whole for each item. A nested `@Each` that reuses the loop
  name keeps its own variable. Upstream substituted the outer value into it, so
  `@Each(xs, "t", t + @Sum(ys))`, where `ys` is itself an `@Each` over `"t"`,
  computed the wrong numbers.

`tests/openui-evaluation-cost.test.mjs` fails without the patch: about 1.9 million
`@Exp` calls instead of 674, and `0,31,62` instead of `30,31,32`. Both the
ESM and CommonJS bundles are patched. Recheck the patch when upgrading lang-core.
