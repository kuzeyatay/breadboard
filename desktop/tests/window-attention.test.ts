import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATTENDED_IDLE_SECONDS, ATTENDED_IDLE_SECONDS_POINTER_ELSEWHERE, canReceiveDesktopAlerts, isAttended } from '../src/main/window-attention';

const base = { focused: true, visible: true, minimized: false, idleSeconds: 0, pointerOnWindowDisplay: true };

test('Windows can cover a chat while the owner works in another app without marking the window attended', () => {
  assert.equal(isAttended({...base,focused:false,minimized:true}), false);
  assert.equal(canReceiveDesktopAlerts(true, () => true, () => 'active'), true);
  for (const state of ['idle','locked','unknown'] as const) {
    assert.equal(canReceiveDesktopAlerts(true, () => true, () => state), false);
  }
  assert.equal(canReceiveDesktopAlerts(false, () => true, () => 'active'), false);
  assert.equal(canReceiveDesktopAlerts(true, () => false, () => 'active'), false);
  assert.equal(canReceiveDesktopAlerts(true, () => true, () => { throw Error('unavailable'); }), false);
});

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
