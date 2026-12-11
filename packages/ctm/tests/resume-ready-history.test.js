'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeReadyEstimator } = require('../lib/resume-ready-history');

test('resume readiness history is read asynchronously and cached per agent for ten minutes', async () => {
  let now = 1_000_000;
  let reads = 0;
  const estimator = createResumeReadyEstimator({
    now: () => now,
    readHistory: async (agentType) => {
      reads += 1;
      assert.equal(agentType, 'codex');
      return [
        { agentType, durationMs: 8_000, fileSize: 2_000_000_000 },
        { agentType, durationMs: 10_000, fileSize: 3_000_000_000 },
        { agentType, durationMs: 12_000, fileSize: 4_000_000_000 },
      ];
    },
  });

  const first = await estimator.estimate({ agentType: 'codex', fileSizeBytes: 3_000_000_000 });
  now += 9 * 60_000;
  const second = await estimator.estimate({ agentType: 'codex', fileSizeBytes: 4_000_000_000 });

  assert.equal(reads, 1);
  assert.equal(first.etaSource, 'history');
  assert.equal(second.etaSource, 'history');
});

test('history read failures fail open to the readiness floor', async () => {
  let reads = 0;
  const estimator = createResumeReadyEstimator({
    readHistory: async () => { reads += 1; throw new Error('read pool busy'); },
  });

  assert.deepEqual(await estimator.estimate({ agentType: 'codex', fileSizeBytes: 2_000_000_000 }), {
    etaMs: 11_000,
    etaP90Ms: 11_000,
    etaSource: 'floor',
  });
  await estimator.estimate({ agentType: 'codex', fileSizeBytes: 2_000_000_000 });
  assert.equal(reads, 1, 'a read-pool outage should be negatively cached for the normal TTL');
});
