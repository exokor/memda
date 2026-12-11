'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  beginSwitchEpisode,
  noteDestructiveWrite,
  settleSwitchEpisode,
} = require('../public/js/state-sync-client');

test('switch paint ledger reports a destructive-write budget breach', () => {
  const episode = beginSwitchEpisode('session-1', 1000);
  noteDestructiveWrite(episode, 'l0-cache', 1001);
  noteDestructiveWrite(episode, 'snapshot-restore', 1002);
  assert.deepEqual(settleSwitchEpisode(episode, 1100), {
    switchId: episode.switchId,
    sessionId: 'session-1',
    destructiveWrites: 2,
    sources: ['l0-cache', 'snapshot-restore'],
    deferredRecovery: [],
    budgetExceeded: true,
    durationMs: 100,
  });
});

test('idle fast-path switch remains within the one-paint budget', () => {
  const episode = beginSwitchEpisode('session-2', 2000);
  noteDestructiveWrite(episode, 'idle-keyframe', 2001);
  assert.equal(settleSwitchEpisode(episode, 2010).budgetExceeded, false);
});
