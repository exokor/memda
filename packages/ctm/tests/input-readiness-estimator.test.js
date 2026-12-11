'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateResumeReadyMs } = require('../lib/input-readiness');

const GIB = 1024 ** 3;

test('large Codex resumes use measured history instead of the legacy size model', () => {
  const result = estimateResumeReadyMs({
    fileSizeBytes: 3.82 * GIB,
    agentType: 'codex',
    history: [
      { agentType: 'codex', durationMs: 11_500, fileSize: 3.82 * GIB },
      { agentType: 'codex', durationMs: 11_400, fileSize: 3.69 * GIB },
      { agentType: 'codex', durationMs: 5_300, fileSize: 1.48 * GIB },
      { agentType: 'codex', durationMs: 8_900, fileSize: 1.39 * GIB },
    ],
  });

  assert.equal(result.etaSource, 'history');
  assert.ok(result.etaMs >= 5_000 && result.etaMs <= 30_000, result);
  assert.ok(result.etaP90Ms >= result.etaMs, result);
});

test('history is scoped to the same size bucket and agent type', () => {
  const result = estimateResumeReadyMs({
    fileSizeBytes: 2 * GIB,
    agentType: 'codex',
    history: [
      { agentType: 'claude', durationMs: 90_000, fileSize: 2 * GIB },
      { agentType: 'codex', durationMs: 12_000, fileSize: 2 * GIB },
      { agentType: 'codex', durationMs: 10_000, fileSize: 900 * 1024 ** 2 },
      { agentType: 'codex', durationMs: 9_000, fileSize: 3 * GIB },
      { agentType: 'codex', durationMs: 8_000, fileSize: 128 * 1024 ** 2 },
    ],
  });

  assert.equal(result.etaSource, 'floor');
  assert.equal(result.etaMs, 11_000);
  assert.equal(result.etaP90Ms, 11_000);
});

test('the legacy model is only exposed when explicitly requested without enough history', () => {
  const floor = estimateResumeReadyMs({ fileSizeBytes: GIB, history: [] });
  const model = estimateResumeReadyMs({ fileSizeBytes: GIB, history: [], fallback: 'model' });

  assert.equal(floor.etaSource, 'floor');
  assert.equal(floor.etaMs, 11_000);
  assert.equal(model.etaSource, 'model');
  assert.equal(model.etaMs, 22_000);
  assert.ok(model.etaP90Ms >= model.etaMs);
});

test('history p90 is padded and estimates remain bounded', () => {
  const result = estimateResumeReadyMs({
    fileSizeBytes: 512 * 1024 ** 2,
    agentType: 'claude',
    history: [
      { agentType: 'claude', durationMs: 2_000, fileSize: 512 * 1024 ** 2 },
      { agentType: 'claude', durationMs: 4_000, fileSize: 512 * 1024 ** 2 },
      { agentType: 'claude', durationMs: 40_000, fileSize: 512 * 1024 ** 2 },
    ],
    maxMs: 30_000,
  });

  assert.deepEqual(result, {
    etaMs: 4_000,
    etaP90Ms: 30_000,
    etaSource: 'history',
  });
});
