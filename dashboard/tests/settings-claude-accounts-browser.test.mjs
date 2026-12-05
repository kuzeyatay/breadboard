import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { CLAUDE_PROVIDER } from "../src/lib/cliproxy/claude-provider.ts";

test("Intelligence Accounts keeps Claude setup usable when the subscription overview fails", async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    bundle: true, write: false, platform: "browser", jsx: "automatic", outfile: "menu.js",
    alias: { "@": path.join(root, "src") },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import { useState, useRef } from "react";
      import { createRoot } from "react-dom/client";
      import { AssistantIntelligenceMenu } from "@/app/components/assistant-intelligence-menu";
      function Menu() {
        const [panel, onPanelChange] = useState(null);
        return <AssistantIntelligenceMenu effortOptions={[]} reasoningEffort="low"
          model="cliproxy/claude-sonnet-5" models={["cliproxy/claude-sonnet-5"]} modelsLoading={false}
          viewportBounded={false} panel={panel} onPanelChange={onPanelChange}
          settingsButtonRef={useRef(null)} settingsInitialTab="account" />;
      }
      createRoot(document.getElementById("root")).render(<Menu />);
    ` },
  });
  const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let state = "connected";
  let probeFailed = false;
  const actions = [];
  await page.route("http://accounts.test/**", route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    switch (pathname) {
      case "/":
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      case "/api/cliproxy/status": {
        if (!searchParams.has("provider")) return route.fulfill({ status: 503, json: {} });
        assert.equal(searchParams.get("provider"), "claude");
        if (probeFailed) return route.abort();
        if (state === "installing" && searchParams.get("refresh") === "1") state = "installed";
        const connected = state === "connected";
        return route.fulfill({ json: {
          claudeInstalled: state === "installed" || connected, claudeStatusError: null,
          providers: [{ ...CLAUDE_PROVIDER, connected }],
          accounts: connected ? [{ provider: "claude", file: "claude-code-session.json",
            vendorLabel: "Anthropic", account: "existing@example.test", active: true }] : [],
          running: connected, models: connected ? ["claude-sonnet-5"] : [],
        } });
      }
      case "/api/optional-components":
        if (request.method() === "POST") {
          actions.push(request.postDataJSON());
          state = "installing";
          return route.fulfill({ json: { ok: true, jobId: "test-install" } });
        }
        assert.equal(searchParams.get("job"), "test-install");
        return route.fulfill({ json: { ok: true, job: { done: true, ok: true, message: "Installed" } } });
      case "/api/cliproxy/login":
        if (request.method() === "POST") {
          actions.push(request.postDataJSON());
          return route.fulfill({ json: { state: "claude-code:test-login", flow: "local" } });
        }
        if (request.method() === "GET") state = "connected";
        return route.fulfill({ json: { complete: true } });
      case "/api/chatmock/providers":
        return route.fulfill({ json: { providers: [] } });
      case "/api/chatmock/openaiweb":
      case "/api/chatmock/googleweb":
        return route.fulfill({ json: { models: [], signedIn: false, browser: { available: false } } });
      default:
        return route.fulfill({ json: { models: [] } });
    }
  });
  const openAccounts = async () => {
    await page.goto("http://accounts.test/");
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  };
  const accounts = page.getByRole("tabpanel", { name: "Accounts" });
  const install = accounts.getByRole("button", { name: "Install Claude Code" });
  await openAccounts();
  await expect(accounts.getByText("existing@example.test")).toBeVisible();
  await expect(install).toHaveCount(0);
  assert.deepEqual(actions, []);

  probeFailed = true;
  state = "missing";
  await openAccounts();
  await expect(accounts.getByText("Anthropic", { exact: true })).toBeVisible();
  await expect(accounts.getByText("Status unavailable")).toBeVisible();
  await expect(install).toHaveCount(0);
  probeFailed = false;
  await accounts.getByRole("button", { name: "Retry account check" }).click();
  await install.click();
  await accounts.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(accounts.getByText("existing@example.test")).toBeVisible();
  assert.deepEqual(actions, [{ id: "claude-code", action: "install" }, { provider: "claude" }]);
  assert.deepEqual(errors, []);
});
