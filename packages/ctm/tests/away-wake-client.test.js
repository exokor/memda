'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const AwayWakeClient = require('../public/js/away-wake-client');

test('wake payload is bounded, normalized, and carries the active session', () => {
  const sessions = Array.from({ length: 70 }, (_, i) => ({ id: `s${i}`, lastSeq: i, epoch: 2 }));
  const payload = AwayWakeClient.wakeResyncPayload({ hiddenForMs: 1234, activeSessionId: 's69', sessions });
  assert.equal(payload.type, 'wake-resync');
  assert.equal(payload.sessions.length, 64);
  assert.equal(payload.sessions[0].id, 's69');
  assert.equal(payload.hiddenForMs, 1234);
});

test('wake stages track refresh progress without owning input', () => {
  let state = AwayWakeClient.createWakeState({ at: 100, hiddenForMs: 5000 });
  assert.deepEqual(state, {
    stage: 'WAKE_PAINT', startedAt: 100, hiddenForMs: 5000, wakeToInteractiveMs: 0,
  });
  state = AwayWakeClient.advanceWakeState(state, 'painted', 120);
  assert.equal(state.stage, 'WAKE_ACTIVE');
  state = AwayWakeClient.advanceWakeState(state, 'active-ready', 350);
  assert.equal(state.stage, 'WAKE_STATUS');
  assert.equal(state.wakeToInteractiveMs, 250);
  assert.equal(Object.hasOwn(state, 'inputLocked'), false);
  state = AwayWakeClient.advanceWakeState(state, 'status-applied', 400);
  assert.equal(state.stage, 'WAKE_LAZY');
});

test('a dirty manifest is covered only by a current rendered keyframe', () => {
  const row = { id: 's1', dirty: true, seq: 12 };
  assert.equal(AwayWakeClient.renderedFrameCoversManifest({ id: 's1', baseSeq: 11, seq: 12 }, row), false);
  assert.equal(AwayWakeClient.renderedFrameCoversManifest({ id: 's1', baseSeq: 0, seq: 11 }, row), false);
  assert.equal(AwayWakeClient.renderedFrameCoversManifest({ id: 's1', baseSeq: 0, seq: 12 }, row), true);
  assert.equal(AwayWakeClient.renderedFrameCoversManifest({ id: 's1', baseSeq: 0, seq: 13 }, row), true);
});

test('one away episode is consumed exactly once across visibility and resume signals', () => {
  let episode = AwayWakeClient.createWakeEpisodeState();
  episode = AwayWakeClient.armWakeEpisode(episode, { at: 1_000, reason: 'hidden' });
  episode = AwayWakeClient.armWakeEpisode(episode, { at: 1_100, reason: 'freeze' });
  const visible = AwayWakeClient.consumeWakeEpisode(episode, { at: 6_000, reason: 'visibility' });
  assert.equal(visible.wake.hiddenForMs, 5_000);
  assert.equal(visible.wake.generation, 1);
  assert.equal(AwayWakeClient.consumeWakeEpisode(visible.state, { at: 9_500, reason: 'resume' }).wake, null);
  const next = AwayWakeClient.armWakeEpisode(visible.state, { at: 20_000, reason: 'hidden' });
  const wake = AwayWakeClient.consumeWakeEpisode(next, { at: 21_000, reason: 'visibility' });
  assert.equal(wake.wake.generation, 2);
  assert.equal(wake.wake.hiddenForMs, 1_000);
});

test('persisted pageshow can synthesize one wake episode when no away event was observed', () => {
  const pageshow = AwayWakeClient.consumeWakeEpisode(AwayWakeClient.createWakeEpisodeState(), {
    at: 5_000, hiddenForMs: 2_000, reason: 'pageshow', force: true,
  });
  assert.equal(pageshow.wake.generation, 1);
  assert.equal(pageshow.wake.hiddenForMs, 2_000);
  assert.equal(AwayWakeClient.consumeWakeEpisode(pageshow.state, { at: 5_100, reason: 'resume' }).wake, null);
});

test('wake digest normalization is bounded and preserves a full-resync request', () => {
  const digest = AwayWakeClient.normalizeWakeDigest({
    events: Array.from({ length: 600 }, (_, i) => ({ type: 'session-activity', id: `s${i}` })),
    fullResync: true,
    bulkDirty: true,
  });
  assert.equal(digest.events.length, 512);
  assert.equal(digest.fullResync, true);
  assert.equal(digest.bulkDirty, true);
});

test('away-wake exposes no input queue or socket lifecycle policy', () => {
  for (const retired of [
    'socketIsStale', 'reconnectDelayMs', 'reconnectPollDecision',
    'socketLivenessDecision', 'wakeInputLockExpired', 'queueWakeInput',
  ]) assert.equal(Object.hasOwn(AwayWakeClient, retired), false, retired);
});
