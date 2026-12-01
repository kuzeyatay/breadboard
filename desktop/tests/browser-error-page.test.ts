import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BROWSER_CRASH_PAGE_PREFIX, SAD_BREAD_SVG, browserCrashPage, browserErrorPageScript, browserHttpErrorCopy, browserLoadErrorCopy,
} from "../src/main/browser-error-page";

test("each kind of failed load gets its own plain explanation", () => {
  const cases: Array<[number, string, RegExp, RegExp]> = [
    [-102, "ERR_CONNECTION_REFUSED", /can’t be reached/, /example\.com refused to connect/],
    [-105, "ERR_NAME_NOT_RESOLVED", /can’t be reached/, /server address could not be found/],
    [-106, "ERR_INTERNET_DISCONNECTED", /No internet/, /offline/],
    [-118, "ERR_CONNECTION_TIMED_OUT", /can’t be reached/, /took too long/],
    [-201, "ERR_CERT_DATE_INVALID", /not private/, /expired/],
    [-202, "ERR_CERT_AUTHORITY_INVALID", /not private/, /not trusted/],
    [-107, "ERR_SSL_PROTOCOL_ERROR", /secure connection/, /could not trust/],
    [-310, "ERR_TOO_MANY_REDIRECTS", /isn’t working/, /too many times/],
    [-20, "ERR_BLOCKED_BY_CLIENT", /blocked/, /ad blocker/],
    [-324, "ERR_EMPTY_RESPONSE", /isn’t working/, /didn’t send any data/],
    [-999, "ERR_SOMETHING_NEW", /can’t be reached/, /could not be loaded/],
  ];
  for (const [code, name, heading, message] of cases) {
    const copy = browserLoadErrorCopy(code, name, "https://example.com/a/b?c=1");
    assert.match(copy.heading, heading, name);
    assert.match(copy.message, message, name);
    assert.equal(copy.code, name);
    assert.equal(copy.tab, "example.com");
  }
  assert.equal(browserLoadErrorCopy(-106, "ERR_INTERNET_DISCONNECTED", "https://example.com/").retryWhenOnline, true);
  assert.equal(browserLoadErrorCopy(-2, "", "https://example.com/").code, "ERR_FAILED (-2)");
});

test("error statuses with nothing to show are named", () => {
  assert.match(browserHttpErrorCopy(404, "https://example.com/missing").heading, /can’t be found/);
  assert.equal(browserHttpErrorCopy(404, "https://example.com/missing").code, "HTTP ERROR 404");
  assert.match(browserHttpErrorCopy(503, "https://example.com/").message, /unable to handle/);
  assert.match(browserHttpErrorCopy(418, "https://example.com/").heading, /isn’t working/);
});

test("the page cannot be steered by the address that failed", () => {
  const hostile = "https://example.com/</script><script>alert(1)</script>?q=\"'<img src=x onerror=alert(1)>";
  const script = browserErrorPageScript(browserLoadErrorCopy(-102, "ERR_CONNECTION_REFUSED", hostile), { theme: "light", only: "error-document" });
  assert.equal(script.includes("</script>"), false);
  assert.equal(script.includes("<img"), false);
  // A made-up description from anywhere but Chromium is not echoed.
  assert.equal(browserLoadErrorCopy(-102, "<b>x</b>", hostile).code, "ERR_FAILED (-102)");
  const crash = decodeURIComponent(browserCrashPage(hostile, "dark").slice("data:text/html;charset=utf-8,".length));
  assert.equal(crash.split("</script>").length, 2, "only the page's own script closes");
  assert.equal(browserCrashPage(hostile, "dark").startsWith(BROWSER_CRASH_PAGE_PREFIX), true);
});

test("the sad bread is drawn on every version of the page", () => {
  assert.match(SAD_BREAD_SVG, /^<svg /);
  const whole = browserErrorPageScript(browserLoadErrorCopy(-102, "ERR_CONNECTION_REFUSED", "https://example.com/"), { theme: "dark", only: "error-document" });
  const frame = browserErrorPageScript(browserLoadErrorCopy(-27, "ERR_BLOCKED_BY_RESPONSE", "https://example.com/"), { theme: "dark", frame: true, only: "error-document" });
  for (const script of [whole, frame]) assert.equal(script.includes("bb-bread"), true);
  assert.equal(whole.includes("bb-error-reload"), true);
  // Inside another page there is one line and no button.
  assert.equal(frame.includes("id=\\\"bb-error-reload"), false);
  assert.equal(frame.includes("refused to connect"), true);
});
