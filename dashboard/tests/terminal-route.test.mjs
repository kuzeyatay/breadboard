import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// Next resolves "next/navigation" itself; plain Node needs the file name.
registerHooks({ resolve: (specifier, context, next) => next(specifier === "next/navigation" ? "next/navigation.js" : specifier, context) });

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");

// The Terminal had two addresses (/new-tab and /dashboard). It has one now.
test("the Terminal's old addresses forward to /terminal with the query intact", async () => {
  const { redirectToTerminal } = await import("../src/lib/terminal-redirect.ts");
  const target = async (params) => {
    try { await redirectToTerminal(Promise.resolve(params)); } catch (error) { return String(error.digest).split(";")[2]; }
    assert.fail("expected a redirect");
  };
  assert.equal(await target({}), "/terminal");
  assert.equal(await target({ terminalChat: "conv_a b" }), "/terminal?terminalChat=conv_a+b");
  assert.equal(await target({ fixture: ["1", "2"], theme: "dark" }), "/terminal?fixture=1&fixture=2&theme=dark");
  for (const route of ["dashboard", "new-tab"]) {
    assert.match(read(`../src/app/${route}/page.tsx`), /return redirectToTerminal\(searchParams\);/);
  }
  assert.match(read("../src/app/terminal/page.tsx"), /<DashboardPageShell combinedHome initialTerminalChatId=\{initialTerminalChatId\} \/>/);
});
