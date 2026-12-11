'use strict';

// The row-high-water-mark comparison the catch-up ladder uses to decide
// "is this view behind the durable store?". The bug was that the v4 PAGE carries no
// projectionEpoch (real envelope: { maxRowId, indexSpace: 'global-item-id' }) while the
// conversation-updated PUSH does ({ maxRowId, projectionEpoch, rowCount }), and the
// normalizer coerced the page's absent epoch to 0 (Number(null) === 0). Because the epoch
// was compared FIRST, every push looked newer than every page and the ladder never finished.
//
// These tests drive the REAL shapes through the exported helpers (the same copy the page
// runs) and pin: an unknown epoch is null, never 0; the epoch decides only when BOTH sides
// carry a finite one; otherwise the global row id decides.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const StreamView = require('../public/js/stream-view');

const { _normalizeConversationRowHwm, _mergeConversationRowHwm, _conversationRowHwmFromView,
  _conversationRowHwmBehind } = StreamView;

// The exact envelopes the server sends (shape only; ids are synthetic).
const pageBody = (maxRowId) => ({ rowHwm: { maxRowId, indexSpace: 'global-item-id' } });
const pushBody = (maxRowId, projectionEpoch) => ({
  rowHwm: { maxRowId, projectionEpoch, rowCount: 410 },
});

test('an absent/empty projectionEpoch normalizes to null, never 0', () => {
  assert.equal(_normalizeConversationRowHwm(pageBody(99500)).projectionEpoch, null);
  assert.equal(_normalizeConversationRowHwm({ rowHwm: { maxRowId: 1, projectionEpoch: null } }).projectionEpoch, null);
  assert.equal(_normalizeConversationRowHwm({ rowHwm: { maxRowId: 1, projectionEpoch: '' } }).projectionEpoch, null);
  assert.equal(_normalizeConversationRowHwm({ rowHwm: { maxRowId: 1, projectionEpoch: 'not-a-number' } }).projectionEpoch, null);
  // A real epoch survives, whether numeric or dataset-stringified.
  assert.equal(_normalizeConversationRowHwm(pushBody(99500, 2)).projectionEpoch, 2);
  assert.equal(_normalizeConversationRowHwm({ rowHwm: { maxRowId: 1, projectionEpoch: '2' } }).projectionEpoch, 2);
});

test('page (no epoch) vs push (epoch 2) with equal maxRowId is NOT behind', () => {
  const page = _normalizeConversationRowHwm(pageBody(99500));
  const push = _normalizeConversationRowHwm(pushBody(99500, 2));
  assert.equal(_conversationRowHwmBehind(page, push), false);
});

test('a push whose maxRowId advanced IS behind, even with a page epoch of null', () => {
  const page = _normalizeConversationRowHwm(pageBody(99500));
  const push = _normalizeConversationRowHwm(pushBody(99501, 2));
  assert.equal(_conversationRowHwmBehind(page, push), true);
});

test('when BOTH epochs are finite the epoch still decides', () => {
  const page = _normalizeConversationRowHwm({ rowHwm: { maxRowId: 99500, projectionEpoch: 2 } });
  // Same row id, newer generation => behind.
  assert.equal(_conversationRowHwmBehind(page, _normalizeConversationRowHwm({ rowHwm: { maxRowId: 99500, projectionEpoch: 3 } })), true);
  // Same row id, older generation => not behind.
  assert.equal(_conversationRowHwmBehind(page, _normalizeConversationRowHwm({ rowHwm: { maxRowId: 99500, projectionEpoch: 1 } })), false);
  // Equal generation falls through to the row id: a larger row id is behind, an equal one is not.
  assert.equal(_conversationRowHwmBehind(page, _normalizeConversationRowHwm({ rowHwm: { maxRowId: 99501, projectionEpoch: 2 } })), true);
  assert.equal(_conversationRowHwmBehind(page, _normalizeConversationRowHwm({ rowHwm: { maxRowId: 99500, projectionEpoch: 2 } })), false);
});

test('merge keeps the max of the finite epochs, or null when none has one', () => {
  assert.equal(_mergeConversationRowHwm(pageBody(99500), pushBody(99501, 2)).projectionEpoch, 2);
  assert.equal(_mergeConversationRowHwm(pageBody(99500), pageBody(99501)).projectionEpoch, null);
  assert.equal(_mergeConversationRowHwm({ rowHwm: { maxRowId: 1, projectionEpoch: 2 } }, { rowHwm: { maxRowId: 2, projectionEpoch: 5 } }).projectionEpoch, 5);
  // The merged max row id still advances across the epoch-less page.
  assert.equal(_mergeConversationRowHwm(pageBody(99500), pushBody(99501, 2)).maxRowId, 99501);
});

test('a view whose dataset has no projectionEpoch reads as unknown, not epoch 0', () => {
  const convView = { dataset: { rowCount: '410', rowMaxId: '99500', rowMaxMessageIndex: '12', rowMaxTimestamp: '' } };
  const fromView = _conversationRowHwmFromView(convView);
  assert.equal(fromView.projectionEpoch, null);
  // The pushed row is already present (equal row id) => the view is NOT behind.
  assert.equal(_conversationRowHwmBehind(fromView, _normalizeConversationRowHwm(pushBody(99500, 2))), false);

  const withEpoch = { dataset: { rowCount: '410', rowMaxId: '99500', rowMaxMessageIndex: '12', rowMaxTimestamp: '', projectionEpoch: '2' } };
  assert.equal(_conversationRowHwmFromView(withEpoch).projectionEpoch, 2);
});
