'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  beginSwitchEpisode,
  noteEpisodeEpoch,
  noteEpisodePlan,
  noteEpisodePayloadBytes,
  noteEpisodeDiscardedBytes,
  noteEpisodeRepaint,
  noteEpisodeTtp,
  noteEpisodeHotPath,
  buildSwitchEpisodeSummary,
  settleSwitchEpisode,
} = require('../public/js/state-sync-client');

// Drives the
// switch-episode-summary counters through a scripted episode — 2 activation epochs, one 10KB
// seed applied, one 5KB payload rejected, 3 repaints across 2 reasons, ttp 120ms — and asserts
// the exact row shape/numbers `_settleSwitchPaintEpisode` (public/index.html) sends as the
// `switch-episode-summary` client-diag event.

test('switch-episode-summary reports the scripted episode counters', () => {
  const episode = beginSwitchEpisode('session-1', 1000);

  noteEpisodeEpoch(episode);
  noteEpisodeEpoch(episode);

  noteEpisodePlan(episode, 'seed', 'full');
  noteEpisodePayloadBytes(episode, 'seed', 10 * 1024);

  noteEpisodePlan(episode, 'seed', 'append');
  noteEpisodeDiscardedBytes(episode, 5 * 1024);

  noteEpisodeRepaint(episode, 'reason-a');
  noteEpisodeRepaint(episode, 'reason-a');
  noteEpisodeRepaint(episode, 'reason-b');

  noteEpisodeTtp(episode, 120);
  noteEpisodeHotPath(episode, false);

  const summary = buildSwitchEpisodeSummary(episode);

  assert.deepEqual(summary, {
    switchId: episode.switchId,
    sessionId: 'session-1',
    epochs: 2,
    plans: [
      { mode: 'seed', reason: 'full' },
      { mode: 'seed', reason: 'append' },
    ],
    seedBytes: 10 * 1024,
    keyframeBytes: 0,
    discardedBytes: 5 * 1024,
    repaints: { 'reason-a': 2, 'reason-b': 1 },
    ttpMs: 120,
    hotPath: false,
  });
});

test('switch-episode-summary marks hot-reuse switches and never observes keyframe bytes', () => {
  const episode = beginSwitchEpisode('session-2', 2000);
  noteEpisodeEpoch(episode);
  noteEpisodePayloadBytes(episode, 'keyframe', 4096);
  noteEpisodeHotPath(episode, true);
  noteEpisodeTtp(episode, 12);

  const summary = buildSwitchEpisodeSummary(episode);
  assert.equal(summary.hotPath, true);
  assert.equal(summary.keyframeBytes, 4096);
  assert.equal(summary.epochs, 1);
  assert.equal(summary.ttpMs, 12);
});

test('switch-episode-summary counters freeze once the episode settles', () => {
  const episode = beginSwitchEpisode('session-3', 3000);
  noteEpisodeEpoch(episode);
  noteEpisodeRepaint(episode, 'reason-a');

  settleSwitchEpisode(episode, 3050);
  assert.equal(episode.settled, true);

  // Post-settle note calls must be no-ops (mirrors noteDestructiveWrite's guard) — a late/racy
  // call after the summary has already been read and sent must never corrupt it.
  noteEpisodeEpoch(episode);
  noteEpisodeRepaint(episode, 'reason-a');
  noteEpisodePlan(episode, 'seed', 'full');
  noteEpisodePayloadBytes(episode, 'seed', 999);
  noteEpisodeDiscardedBytes(episode, 999);
  noteEpisodeTtp(episode, 999);
  noteEpisodeHotPath(episode, true);

  const summary = buildSwitchEpisodeSummary(episode);
  assert.equal(summary.epochs, 1);
  assert.deepEqual(summary.repaints, { 'reason-a': 1 });
  assert.deepEqual(summary.plans, []);
  assert.equal(summary.seedBytes, 0);
  assert.equal(summary.discardedBytes, 0);
  assert.equal(summary.ttpMs, null);
  assert.equal(summary.hotPath, false);
});

test('buildSwitchEpisodeSummary returns null for a missing episode', () => {
  assert.equal(buildSwitchEpisodeSummary(null), null);
});
