import { test } from "node:test";
import assert from "node:assert/strict";
import { browserUserAgent, googleSignInUserAgent, identifyToGoogleSignIn } from "../src/main/browser-user-agent";

test("browser identity retains the installed Chromium version and OS without shell products", () => {
  for (const os of ["Windows NT 10.0; Win64; x64", "X11; Linux x86_64", "Macintosh; Intel Mac OS X 10_15_7"]) {
    const prefix = `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko)`;
    const expected = `${prefix} Chrome/130.0.6723.191 Safari/537.36`;
    for (const product of ["", "breadboard-desktop/0.1.0 ", "Breadboard/0.1.0 "]) {
      assert.equal(browserUserAgent(`${prefix} ${product}Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36`), expected);
    }
    assert.equal(browserUserAgent(expected), expected);
  }
});

test("browser identity preserves other products and does not manufacture Chromium support", () => {
  const custom = "Mozilla/5.0 Chrome/140.0.1.2 Electron/38.0.0 Safari/537.36 Custom/1.0";
  assert.equal(browserUserAgent(custom), "Mozilla/5.0 Chrome/140.0.1.2 Safari/537.36 Custom/1.0");
  for (const value of ["", "custom-client", "Mozilla/5.0 Firefox/140.0"]) {
    assert.equal(browserUserAgent(value), value);
  }
});

test("Google's sign-in host is told the browser is Breadboard, and only that host", () => {
  const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.7871.250 Safari/537.36";
  const named = chrome.replace(" Safari/", " Breadboard/0.1.24 Safari/");
  assert.equal(googleSignInUserAgent(chrome, "0.1.24"), named);
  assert.equal(googleSignInUserAgent(named, "0.1.25"), named);
  assert.equal(googleSignInUserAgent("Mozilla/5.0 Firefox/140.0", "0.1.24"), "Mozilla/5.0 Firefox/140.0");
  assert.equal(googleSignInUserAgent("Mozilla/5.0 Chrome/150.0.1.2", "1 (x)\r\n"), "Mozilla/5.0 Chrome/150.0.1.2 Breadboard/1x");

  const registrations: { urls: string[]; listener: (details: { requestHeaders: Record<string, string> }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void }[] = [];
  const browserSession = { webRequest: { onBeforeSendHeaders: (filter: { urls: string[] }, listener: typeof registrations[number]["listener"]) => { registrations.push({ urls: filter.urls, listener }); } } };
  identifyToGoogleSignIn(browserSession, "0.1.24");
  identifyToGoogleSignIn(browserSession, "0.1.24");
  assert.equal(registrations.length, 1);
  assert.deepEqual(registrations[0]!.urls, ["https://accounts.google.com/*"]);
  let sent: Record<string, string> = {};
  registrations[0]!.listener({ requestHeaders: { "user-agent": chrome, Accept: "text/html" } }, response => { sent = response.requestHeaders; });
  assert.deepEqual(sent, { "user-agent": named, Accept: "text/html" });
});
