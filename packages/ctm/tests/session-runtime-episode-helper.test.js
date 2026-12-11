'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const os = require('node:os');
const path = require('node:path');

const { createSessionRuntimeEpisode } = require('./helpers/session-runtime-episode');

const BUILD = 'a'.repeat(40);
const TEST_DATA_DIR = path.join(os.tmpdir(), 'ctm-session-runtime-episode-helper-test');
const TEST_HOME_DIR = path.join(TEST_DATA_DIR, 'home');

function valid(overrides = {}) {
  return {
    episodeId: 'episode-cold-start-1',
    sessionId: 'session-1',
    authority: 'attachment',
    scenarioClass: 'cold-start',
    stage: 'candidate',
    candidateBuildSha: BUILD,
    candidateContract: 'session-runtime-attachment-v1',
    controlContract: 'legacy-attachment-v1',
    viewer: { clientId: 'desktop', socketGeneration: 1 },
    resources: { ctmPort: 7460, memdaPort: 7461, dataDir: TEST_DATA_DIR, home: TEST_HOME_DIR },
    ...overrides,
  };
}

test('a complete episode emits one digest-only observation after all exact-boundary checks pass', async () => {
  const writes = [];
  const episode = createSessionRuntimeEpisode(valid(), {
    appendObservation: async (row) => writes.push(row),
  });
  episode.compare('subscribe-accepted', { connected: true }, { connected: true });
  episode.note('viewer-registered');
  episode.note('scenario-complete');
  const result = await episode.complete();
  assert.equal(result.ok, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].outcome, 'match');
  assert.equal(writes[0].comparisonDisposition, 'comparable');
  assert.match(writes[0].viewerKeyDigest, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(writes[0]).includes('desktop'), false);
  assert.equal(await episode.complete(), result, 'completion is one idempotent receipt');
  assert.equal(writes.length, 1);
});

test('mismatch, missing registration, skip, mixed build, write failure, and primary ports fail closed', async () => {
  assert.throws(() => createSessionRuntimeEpisode(valid({
    resources: { ctmPort: 3456, memdaPort: 7461, dataDir: TEST_DATA_DIR, home: TEST_HOME_DIR },
  })), /primary/);
  assert.throws(() => createSessionRuntimeEpisode(valid({ candidateBuildSha: BUILD.replace(/^a/, 'b') }), {
    expectedBuildSha: BUILD,
  }), /mixed build/);

  const mismatchWrites = [];
  const mismatch = createSessionRuntimeEpisode(valid(), {
    appendObservation: async (row) => mismatchWrites.push(row),
  });
  mismatch.compare('subscribe-accepted', { connected: true }, { connected: false });
  mismatch.note('viewer-registered');
  mismatch.note('scenario-complete');
  const mismatchResult = await mismatch.complete();
  assert.equal(mismatchResult.ok, false);
  assert.equal(mismatchResult.observation.outcome, 'mismatch');
  assert.equal(mismatchWrites.length, 1, 'failed candidate evidence must remain durable');

  const incompleteCases = [
    (episode) => {
      episode.compare('subscribe-accepted', { connected: true }, { connected: true });
      episode.note('scenario-complete');
    },
    (episode) => {
      episode.compare('subscribe-accepted', { connected: true }, { connected: true });
      episode.note('viewer-registered');
      episode.skip('forced-skip');
    },
  ];
  for (const arrange of incompleteCases) {
    const writes = [];
    const episode = createSessionRuntimeEpisode(valid(), {
      appendObservation: async (row) => writes.push(row),
    });
    arrange(episode);
    const result = await episode.complete();
    assert.equal(result.ok, false);
    assert.equal(result.observation.comparisonDisposition, 'incomplete');
    assert.equal(writes.length, 1, 'incomplete episodes must block durable readiness');
  }

  const writeFailure = createSessionRuntimeEpisode(valid(), {
    appendObservation: async () => { throw new Error('injected write failure'); },
  });
  writeFailure.compare('subscribe-accepted', { connected: true }, { connected: true });
  writeFailure.note('viewer-registered');
  writeFailure.note('scenario-complete');
  const result = await writeFailure.complete();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'evidence_write_failed');
});

test('isolation is derived from resources.dataDir/home, not caller-asserted booleans', () => {
  assert.throws(() => createSessionRuntimeEpisode(valid({
    resources: { ctmPort: 7460, memdaPort: 7461, isolatedHome: true, isolatedData: true },
  })), /caller-asserted boolean/);
  assert.throws(() => createSessionRuntimeEpisode(valid({
    resources: { ctmPort: 7460, memdaPort: 7461, dataDir: '/Users/example-nobody/.memda/data', home: '/Users/example-nobody/.memda/data/home' },
  })), /isolated home and data roots/);
});
