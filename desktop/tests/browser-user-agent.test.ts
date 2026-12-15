import { test } from "node:test";
import assert from "node:assert/strict";
import { browserUserAgent, chromeBrands, chromeClientHints, googleSignInUserAgent, identifyBrowser, KEEPS_CHROMIUM_HINTS } from "../src/main/browser-user-agent";

test("browser identity keeps the OS and reduces the Chromium version like Chrome, without shell products", () => {
  for (const os of ["Windows NT 10.0; Win64; x64", "X11; Linux x86_64", "Macintosh; Intel Mac OS X 10_15_7"]) {
    const prefix = `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko)`;
    const expected = `${prefix} Chrome/130.0.0.0 Safari/537.36`;
    for (const product of ["", "breadboard-desktop/0.1.0 ", "Breadboard/0.1.0 "]) {
      assert.equal(browserUserAgent(`${prefix} ${product}Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36`), expected);
    }
    assert.equal(browserUserAgent(expected), expected);
  }
});

test("browser identity preserves other products and does not manufacture Chromium support", () => {
  const custom = "Mozilla/5.0 Chrome/140.0.1.2 Electron/38.0.0 Safari/537.36 Custom/1.0";
  assert.equal(browserUserAgent(custom), "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36 Custom/1.0");
  for (const value of ["", "custom-client", "Mozilla/5.0 Firefox/140.0"]) {
    assert.equal(browserUserAgent(value), value);
  }
});

test("client hints are exactly the ones Google Chrome sends for its version", () => {
  // Real Chrome headers: 120, 124 and 131 cover three of the six brand orders.
  const hint = (version: string) => chromeClientHints(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`)!["sec-ch-ua"];
  assert.equal(hint("120.0.6099.71"), '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"');
  assert.equal(hint("124.0.6367.60"), '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"');
  assert.equal(hint("131.0.6778.86"), '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"');
  // Electron 43's own GREASE brand at 150 is "Not;A=Brand";v="8".
  assert.deepEqual(chromeBrands("150.0.7871.250", true), [
    { brand: "Not;A=Brand", version: "8.0.0.0" }, { brand: "Chromium", version: "150.0.7871.250" }, { brand: "Google Chrome", version: "150.0.7871.250" }]);
  assert.deepEqual(chromeClientHints("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.1.2 Safari/537.36"),
    { "sec-ch-ua": '"Not;A=Brand";v="8", "Chromium";v="150", "Google Chrome";v="150"', "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"macOS"' });
  for (const value of ["Mozilla/5.0 Firefox/140.0", "Mozilla/5.0 (Linux; Android 14) Chrome/150.0.1.2 Mobile Safari/537.36"]) assert.equal(chromeClientHints(value), null);
  for (const host of ["accounts.google.com", "www.google.com", "google.co.uk", "www.youtube.com", "fonts.gstatic.com", "lh3.googleusercontent.com"]) assert.ok(KEEPS_CHROMIUM_HINTS.test(host), host);
  for (const host of ["www.sciencedirect.com", "notgoogle.com", "google.com.evil.example"]) assert.ok(!KEEPS_CHROMIUM_HINTS.test(host), host);
});

test("one header listener: Breadboard named to Google sign-in, Chrome hints elsewhere, Google untouched", () => {
  const full = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.7871.250 Safari/537.36";
  const chrome = browserUserAgent(full);
  assert.equal(chrome, full.replace("150.0.7871.250", "150.0.0.0"));
  // The sign-in host sees exactly what it saw before the reduction: full version + Breadboard.
  const named = full.replace(" Safari/", " Breadboard/0.1.24 Safari/");
  assert.equal(googleSignInUserAgent(full, "0.1.24"), named);
  assert.equal(googleSignInUserAgent(named, "0.1.25"), named);
  assert.equal(googleSignInUserAgent("Mozilla/5.0 Firefox/140.0", "0.1.24"), "Mozilla/5.0 Firefox/140.0");
  assert.equal(googleSignInUserAgent("Mozilla/5.0 Chrome/150.0.1.2", "1 (x)\r\n"), "Mozilla/5.0 Chrome/150.0.1.2 Breadboard/1x");

  type Listener = (details: { url: string; requestHeaders: Record<string, string> }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void;
  const registrations: { urls: string[]; listener: Listener }[] = [];
  const browserSession = { webRequest: { onBeforeSendHeaders: (filter: { urls: string[] }, listener: Listener) => { registrations.push({ urls: filter.urls, listener }); } } };
  identifyBrowser(browserSession, "0.1.24", "150.0.7871.250");
  identifyBrowser(browserSession, "0.1.24", "150.0.7871.250");
  assert.equal(registrations.length, 1);
  const send = (url: string, extra: Record<string, string> = {}) => {
    let sent: Record<string, string> = {};
    registrations[0]!.listener({ url, requestHeaders: { "User-Agent": chrome, Accept: "text/html", ...extra } }, response => { sent = response.requestHeaders; });
    return sent;
  };
  assert.deepEqual(send("https://accounts.google.com/v3/signin"), { "User-Agent": named, Accept: "text/html" });
  assert.deepEqual(send("https://www.google.com/search?q=x"), { "User-Agent": chrome, Accept: "text/html" });
  assert.deepEqual(send("http://example.com/"), { "User-Agent": chrome, Accept: "text/html" });
  assert.deepEqual(send("https://www.sciencedirect.com/science/article/pii/S0959438818300485", { "Sec-CH-UA": '"Chromium";v="150"', "Sec-CH-UA-Full-Version-List": '"Chromium";v="150.0.7871.250"' }), {
    "User-Agent": chrome, Accept: "text/html",
    "Sec-CH-UA-Full-Version-List": '"Not;A=Brand";v="8.0.0.0", "Chromium";v="150.0.7871.250", "Google Chrome";v="150.0.7871.250"',
    "sec-ch-ua": '"Not;A=Brand";v="8", "Chromium";v="150", "Google Chrome";v="150"', "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"Windows"',
  });
});
