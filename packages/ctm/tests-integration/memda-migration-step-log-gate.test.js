'use strict';

//
// The `memda-history-v2-migration-step` emitter re-logged a no-op, already-`complete` step every
// 5 minutes per session — the dominant share of ctm.log's bytes. A settled
// no-op is a fact about the session, not a clock-driven event: it is logged once per session per
// process, and again only if its signature changes. Every other step keeps the 5-minute deferred
// repeat, which these tests pin so the narrowing cannot silently become a blanket mute.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  _memdaMigrationMadeProgress,
  _shouldLogMemdaMigrationStep,
  _resetMemdaMigrationLogStateForTest,
} = require('../api-prompts');
const { resolveMigrationDisposition } = require('../lib/memda-history-migration-result');

const T0 = Date.UTC(2026, 9, 25, 12, 0, 0);
const TEN_MINUTES_MS = 10 * 60_000;

// A byte-complete no-op: the source was fully consumed on an earlier pass, so there is nothing
// left to do — the shape api-prompts.js emits for every session on every 5-minute tick.
const NOOP_COMPLETE = {
  state: 'v2',
  action: 'noop',
  hasMore: false,
  generation: 3,
  byteOffset: 4096,
  sourceSize: 4096,
};

test('premise: the settled no-op really resolves to disposition complete', () => {
  assert.equal(resolveMigrationDisposition(NOOP_COMPLETE), 'complete');
  assert.equal(_memdaMigrationMadeProgress(NOOP_COMPLETE), false);
});

test('the first noop/complete step of a session is logged', () => {
  _resetMemdaMigrationLogStateForTest();
  assert.equal(_shouldLogMemdaMigrationStep('session-a', NOOP_COMPLETE, T0), true);
});

test('the same noop/complete signature 10 minutes later is NOT logged', () => {
  _resetMemdaMigrationLogStateForTest();
  assert.equal(_shouldLogMemdaMigrationStep('session-a', NOOP_COMPLETE, T0), true);
  // Exactly one interval later is when the earlier gate started repeating; now it must not.
  assert.equal(_shouldLogMemdaMigrationStep('session-a', NOOP_COMPLETE, T0 + 5 * 60_000), false);
  assert.equal(_shouldLogMemdaMigrationStep('session-a', NOOP_COMPLETE, T0 + TEN_MINUTES_MS), false);
  assert.equal(_shouldLogMemdaMigrationStep('session-a', NOOP_COMPLETE, T0 + 24 * 60 * 60_000), false);
});

test('a changed signature for the same session is a new fact and is logged', () => {
  _resetMemdaMigrationLogStateForTest();
  assert.equal(_shouldLogMemdaMigrationStep('session-a', NOOP_COMPLETE, T0), true);
  const grown = { ...NOOP_COMPLETE, byteOffset: 8192, sourceSize: 8192, generation: 4 };
  assert.equal(_shouldLogMemdaMigrationStep('session-a', grown, T0 + TEN_MINUTES_MS), true);
  // ...and then that new signature is itself settled.
  assert.equal(_shouldLogMemdaMigrationStep('session-a', grown, T0 + 20 * 60_000), false);
});

test('each session logs its own first noop/complete step', () => {
  _resetMemdaMigrationLogStateForTest();
  assert.equal(_shouldLogMemdaMigrationStep('session-a', NOOP_COMPLETE, T0), true);
  assert.equal(_shouldLogMemdaMigrationStep('session-b', NOOP_COMPLETE, T0 + 1), true);
  assert.equal(_shouldLogMemdaMigrationStep('session-b', NOOP_COMPLETE, T0 + 2), false);
});

test('a progress step (action append) is still logged', () => {
  _resetMemdaMigrationLogStateForTest();
  const progress = { state: 'v2', action: 'append', hasMore: true, bytesRead: 128, byteOffset: 512, sourceSize: 4096 };
  assert.equal(_memdaMigrationMadeProgress(progress), true);
  assert.equal(_shouldLogMemdaMigrationStep('session-a', progress, T0), true);
  // Progress short-circuits BEFORE the state map: every progress step logs.
  assert.equal(_shouldLogMemdaMigrationStep('session-a', progress, T0 + 1), true);
});

test('every other no-op keeps the 5-minute deferred repeat', () => {
  _resetMemdaMigrationLogStateForTest();
  // hasMore:true with no continue evidence is a contract violation at EOF — disposition
  // wait_for_source_change, NOT complete, so the narrowing must not touch it.
  const stuckNoop = { state: 'v2', action: 'noop', hasMore: true, generation: 3, byteOffset: 4096, sourceSize: 4096 };
  assert.equal(_memdaMigrationMadeProgress(stuckNoop), false);
  assert.equal(resolveMigrationDisposition(stuckNoop), 'wait_for_source_change');
  assert.equal(_shouldLogMemdaMigrationStep('session-a', stuckNoop, T0), true);
  assert.equal(_shouldLogMemdaMigrationStep('session-a', stuckNoop, T0 + 1000), false);
  assert.equal(_shouldLogMemdaMigrationStep('session-a', stuckNoop, T0 + 5 * 60_000), true);
});
