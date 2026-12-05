import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATTENDED_IDLE_SECONDS, ATTENDED_IDLE_SECONDS_POINTER_ELSEWHERE, isAttended } from '../src/main/window-attention';

const base = { focused: true, visible: true, minimized: false, idleSeconds: 0, pointerOnWindowDisplay: true };

test('a focused window someone is using is attended', () => {
  assert.equal(isAttended(base), true);
  assert.equal(isAttended({ ...base, idleSeconds: ATTENDED_IDLE_SECONDS - 1 }), true);
});

test('an unfocused, hidden or minimized window is never attended', () => {
  assert.equal(isAttended({ ...base, focused: false }), false);
  assert.equal(isAttended({ ...base, visible: false }), false);
  assert.equal(isAttended({ ...base, minimized: true }), false);
});

test('a focused window left alone is background, so notices reach Windows', () => {
  assert.equal(isAttended({ ...base, idleSeconds: ATTENDED_IDLE_SECONDS }), false);
});

test('focus with the pointer on another monitor is background unless the person is typing', () => {
  const elsewhere = { ...base, pointerOnWindowDisplay: false };
  assert.equal(isAttended({ ...elsewhere, idleSeconds: 2 }), true);
  assert.equal(isAttended({ ...elsewhere, idleSeconds: ATTENDED_IDLE_SECONDS_POINTER_ELSEWHERE }), false);
});
