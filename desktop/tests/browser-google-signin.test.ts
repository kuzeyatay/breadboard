import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { attachGoogleSignInHandoff, googleSignInDestination, isGoogleSignInRefusal } from "../src/main/browser-google-signin";

const REFUSED = "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fdrive.google.com%2F&rrk=46";

test("Google sign-in stays in the tab; only Google's refusal page leaves it", () => {
  for (const url of [REFUSED, "https://accounts.google.com/signin/rejected"]) {
    assert.equal(isGoogleSignInRefusal(url), true, url);
  }
  for (const url of [
    "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmail.google.com%2F",
    "https://accounts.google.com/v3/signin/challenge/pwd",
    "https://accounts.google.com/o/oauth2/v2/auth", "https://accounts.google.com/signin/oauth/id?authuser=0",
    "https://accounts.google.com/ServiceLogin?service=mail&continue=https%3A%2F%2Fmail.google.com%2F",
    "https://accounts.google.com/ServiceLogin?passive=true&continue=https%3A%2F%2Fwww.youtube.com%2F",
    "https://accounts.google.com/AccountChooser?continue=x", "https://accounts.google.com/AddSession",
    "https://user@accounts.google.com/v3/signin/rejected", "https://accounts.google.com:8443/v3/signin/rejected",
    "https://accounts.google.com.evil.test/v3/signin/rejected", "http://accounts.google.com/v3/signin/rejected",
    "https://drive.google.com/", "not a url",
  ]) {
    assert.equal(isGoogleSignInRefusal(url), false, url);
    assert.equal(googleSignInDestination(url, "https://example.org/login"), null, url);
  }
});

test("a refusal hands the site being signed in to, not Google's error page, to the system browser", () => {
  assert.equal(googleSignInDestination(REFUSED, "https://example.org/login"), "https://drive.google.com/");
  const bare = "https://accounts.google.com/v3/signin/rejected";
  assert.equal(googleSignInDestination(bare, "https://example.org/login"), "https://example.org/login");
  assert.equal(googleSignInDestination(bare, "about:blank"), "https://accounts.google.com/");
  assert.equal(googleSignInDestination(`${bare}?continue=javascript%3Aalert(1)`), "https://accounts.google.com/");
});

test("only top-level refusals are cancelled and handed off", () => {
  const contents = Object.assign(new EventEmitter(), { getURL: () => "https://drive.google.com/", isDestroyed: () => false });
  const opened: string[] = [];
  attachGoogleSignInHandoff(contents as unknown as WebContents, url => opened.push(url));
  const login = "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fdrive.google.com";
  let cancelled = 0;
  const event = { preventDefault: () => { cancelled++; } };
  contents.emit("will-navigate", event, login);
  contents.emit("will-redirect", event, login, false, true);
  contents.emit("will-redirect", event, REFUSED, false, false);
  contents.emit("did-navigate-in-page", event, REFUSED, false);
  assert.deepEqual(opened, []);
  contents.emit("will-navigate", event, REFUSED);
  contents.emit("will-redirect", event, REFUSED, false, true);
  assert.equal(cancelled, 2);
  contents.emit("did-navigate-in-page", event, REFUSED, true);
  assert.deepEqual(opened, Array(3).fill("https://drive.google.com/"));
  assert.equal(cancelled, 2);
});
