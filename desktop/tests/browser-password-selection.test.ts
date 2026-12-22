import assert from "node:assert/strict";
import { test } from "node:test";
import { loginForField } from "../src/main/browser-password-selection";

const origin = "https://login.example.test";
const first = { origin, username: "student" }, second = { origin, username: "staff" };
const saved = [first, second, { origin: origin + ":8080", username: "staff" }];
const step = { origin, username: "staff", at: 100 };

test("a typed account wins, including on the password step of a two-page login", () => {
  assert.equal(loginForField(saved, origin, "student", step, 150), first);
  assert.equal(loginForField(saved, origin, "", step, 150), second);
  assert.equal(loginForField(saved, origin, "unknown", step, 150), undefined);
  assert.equal(loginForField([first], origin, "", step, 150), undefined);
});

test("no guessed account, cross-origin fill, or expired two-step hint", () => {
  assert.equal(loginForField([second], origin, "", null), second);
  assert.equal(loginForField([second], origin, "student", null), undefined);
  assert.equal(loginForField(saved, origin, "", null), undefined);
  assert.equal(loginForField(saved, origin, "", step, 100 + 10 * 60_000), undefined);
  assert.equal(loginForField(saved, origin, "", { ...step, origin: origin + ":8080" }, 150), undefined);
  assert.equal(loginForField(saved, "https://login.example.test.evil.test", "staff", step, 150), undefined);
  assert.equal(loginForField(saved, "http://login.example.test", "staff", null), undefined);
  assert.equal(loginForField([first,first], origin, "student", null), undefined);
});
