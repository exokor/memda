'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { BrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
const {
  appendAgentRunShadowObservation,
  getAgentRunCutoverReadiness,
  pruneAgentRunShadowObservations,
} = require('../runtime/agent-run-shadow-evidence');

const REAL_WORKER_PATH = path.resolve(__dirname, '..', 'workers', 'brain-owner-worker.js');

test('shadow evidence writes and readiness reads stay on the brain owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-run-shadow-owner-'));
  const client = new BrainOwnerWorkerClient({
    dbPath: path.join(dir, 'brain.db'),
    workerPath: REAL_WORKER_PATH,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const inserted = await appendAgentRunShadowObservation(client, {
      observationId: 'owner-shadow-1',
      runId: 'owner-run-1',
      authority: 'sampling',
      scenarioClass: 'restart-reconnect',
      legacyDigest: 'a'.repeat(64),
      candidateDigest: 'a'.repeat(64),
      matched: true,
      observedAt: '2026-08-30T10:00:00.000Z',
    });
    assert.equal(inserted.inserted, true);
    const readiness = await getAgentRunCutoverReadiness(client, 'sampling', {
      now: Date.parse('2026-08-31T10:00:00.000Z'),
    });
    assert.equal(readiness.total, 1);
    assert.equal(readiness.ready, false);
    assert.equal((await pruneAgentRunShadowObservations(client, {
      now: Date.parse('2026-10-01T10:00:00.000Z'),
    })).expired, 1);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
