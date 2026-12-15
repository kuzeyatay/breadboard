# Verify the server modules before a memory comparison

15 December 2026 · Desktop standalone dashboard

A missing server dependency can replace normal page work with a failure. The [comparison check](../../qa/electron/verify-residency-chunks.mjs) compares the compiler's JavaScript module names with the standalone tree, including nested directories. It verifies the build ID in both trees and checks the actual bytes of modules whose names contain `.db`, `.md` or `.pem`. It reports a digest of the name list and the same manifest and build ID hashes used by the [26-tab runner](../../qa/electron/residency-root.ts). It does not repair files.

Run it once on a completed artifact before timing. Reading the output during the performance test would add disk and CPU work.

```powershell
node qa/electron/verify-residency-chunks.mjs dashboard/.next-desktop
node --test qa/electron/verify-residency-chunks.test.mjs qa/electron/residency-root.test.mjs dashboard/tests/external-runtime-trace-contract.test.mjs
```

## Archived build

The [earlier comparison](tab-events-2026-12-15.md#a-missing-server-module) used a locally repaired build. The original check covered the 27,290 top-level JavaScript files, including five copied back from that build's compiler output. The recursive check found a sixth omitted module in the archived output. An independent inventory of the archive counted 29,222 JavaScript files in the compiler output and 29,221 in the standalone package. The package had one missing file and no extra files. The manifest file SHA-256 was `dba79f876fcae18024dca4409b53df16f0fc617adde673efe706716ae4d17672`.

Of 61 page entries, only the Dashboard directly referenced the parent module. The archived standalone entry and parent contained this chain.

```text
server/app/dashboard/page.js
  server/chunks/ssr/[root-of-the-server]__00ql49o._.js
    server/chunks/ssr/[root-of-the-server]__0p0m.db._.js
```

The last file is a lazy dependency. It was present in the compiler output at 63,218 bytes with SHA-256 `0e1076ac5791ba7f712c0d726c4dd1a82425318c1bf23b89abb6fbd87cde3ff1` and absent in the archived standalone. The measured runs did not establish that the dependency was executed. Preserve the archive with that limitation. Do not treat those results as complete packaged evidence.

## Rebuilt dashboard

The fresh standalone build completed in 108 minutes. TypeScript, all 52 static pages, LiveKit inference and the image-library checks passed. The [trace matcher test](../../dashboard/tests/external-runtime-trace-contract.test.mjs) also passed. The output nevertheless omitted all six JavaScript modules. The matcher test exercises the JavaScript `next-server` rule. Turbopack has a separate route tracing path, so that test alone cannot establish what the standalone folder contains.

The [build step](../../desktop/scripts/build-dashboard.mjs) now checks the server modules after trace safety passes and before publishing the build manifest. [Only missing generated modules](../../desktop/scripts/dashboard-server-chunks.mjs) with the observed compiler names, file structure and matching source map reference qualify for staging. The step refuses linked inputs, conflicting files and unexpected omissions. It copies no maps, databases or credentials. The [artifact tests](../../qa/electron/verify-residency-chunks.test.mjs) cover staging, read-only verification and failure cases.

For this QA build the new step ran separately on the unused scratch output after the build command had returned. It added exactly six modules and preserved the original manifest. A second read-only check verified all 29,222 names including 1,932 nested modules. All six affected files matched the compiler output byte for byte. The ordinary build command still needs an end-to-end rerun with the new step integrated.

| SHA-256 | Value |
| --- | --- |
| Manifest file before and after staging | `01a3df08395b38a4876c5b1e591959e00a67cbdaddd6a34210dec246904a3ef9` |
| Build ID file | `f861868af9ff3e17c245eaac51fa01eeb4857e8cf9c2038df0afbef2cab9c6c0` |
| Sorted module names | `d9793e56daef5ae88432792fc3fc7d7792c227914ec71a5b923b3bd43ea6159f` |

## Repository development dashboard

The existing development build had the same six omissions. With the development app closed, the staging step copied the six files from this build's own compiler output. A separate read-only verification checked all 29,241 names, including 1,927 nested modules, and matched all six affected files byte for byte. The two builds have different IDs. Each comparison uses only one of them.

| SHA-256 | Value |
| --- | --- |
| Manifest file | `81e2e7aeb5420b8b021adbeb8b12ce8610d6f89964df54ef83d153c21edc1957` |
| Build ID file | `e255882a4b010f26388ff664467eb695effd5f7bff040e0f07cc32db62a4f0d8` |
| Sorted module names | `e87a08be837a5b14c4d2f1b5a6cd2a92009a2dfee9f1a0d2509a94a6c634ed48` |
