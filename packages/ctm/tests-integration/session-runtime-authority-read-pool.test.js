'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createReadPoolClient } = require('../lib/read-pool-client');
const { createAuthorityEvidenceStore } = require('../lib/session-runtime/authority-evidence-store');

const BUILD = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);
// The readiness reader runs in a worker on the real clock, so the fixture rows must be
// current relative to it. expiresAt = observedAt + 28 days stays inside RETENTION_MS (30 d).
const NOW = Date.now();
const OBSERVED_AT = new Date(NOW - 86400000).toISOString();
const EXPIRES_AT = new Date(NOW + 27 * 86400000).toISOString();

test('read pool returns exact-build authority readiness without opening a writer on main', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-authority-read-pool-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  try {
    const store = createAuthorityEvidenceStore({ db, maxRowsPerAuthority: 100 });
    const stages = [['candidate', 30], ['rollback', 5], ['post-deletion', 30]];
    for (const [stage, count] of stages) {
      for (let index = 0; index < count; index += 1) {
        store.append({
          observationId: `${stage}-${index}`,
          episodeId: `${stage}-episode-${index}`,
          sessionId: 'read-pool-session',
          viewerKeyDigest: 'c'.repeat(64),
          authority: 'attachment',
          scenarioClass: ['cold-start', 'reconnect', 'restart-reconnect'][index % 3],
          eventType: 'episode-complete',
          controlContract: 'legacy-attachment-v1',
          candidateContract: 'session-runtime-attachment-v1',
          candidateBuildSha: BUILD,
          controlDigest: DIGEST,
          candidateDigest: DIGEST,
          comparisonDisposition: 'comparable',
          outcome: 'match',
          mismatchCode: null,
          criticalFailureCount: 0,
          stage,
          observedAt: OBSERVED_AT,
          expiresAt: EXPIRES_AT,
        });
      }
    }
  } finally {
    db.close();
  }

  const pool = createReadPoolClient({ size: 1 });
  try {
    const result = await pool.request('readSessionRuntimeAuthorityReadiness', {
      dbPath,
      candidateBuildSha: BUILD,
      candidateContracts: { attachment: 'session-runtime-attachment-v1' },
      now: Date.parse('2026-09-04T00:00:00.000Z'),
    });
    const decoded = result.__resultBuffer
      ? JSON.parse(result.__resultBuffer.toString('utf8'))
      : result;
    assert.equal(decoded.qualifiable, true);
    assert.equal(decoded.authorities.attachment.ready, true);
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
