'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  createAuthorityEvidenceStore,
  readAuthorityReadinessFromDb,
} = require('../lib/session-runtime/authority-evidence-store');
const {
  ensureSessionRuntimeAuthorityEvidenceSchema,
  migrateToV20,
} = require('../lib/migrations/v20-session-runtime-authority-evidence');

const BUILD = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);
const OBSERVED_AT = '2026-09-03T12:00:00.000Z';

function observation(index, overrides = {}) {
  const stage = overrides.stage || 'candidate';
  return {
    observationId: 'observation-' + stage + '-' + index,
    episodeId: 'episode-' + stage + '-' + index,
    sessionId: 'session-evidence',
    viewerKeyDigest: 'c'.repeat(64),
    authority: 'attachment',
    scenarioClass: ['cold-start', 'reconnect', 'restart-reconnect'][index % 3],
    eventType: 'episode-complete',
    controlContract: 'legacy-attachment-v1',
    candidateContract: 'session-aggregate-v5',
    candidateBuildSha: BUILD,
    controlDigest: DIGEST,
    candidateDigest: DIGEST,
    comparisonDisposition: 'comparable',
    outcome: 'match',
    mismatchCode: null,
    criticalFailureCount: 0,
    stage,
    observedAt: OBSERVED_AT,
    expiresAt: '2026-10-03T12:00:00.000Z',
    ...overrides,
  };
}

test('v20 creates a separate build-bound authority evidence table', () => {
  const db = new Database(':memory:');
  let version = 19;
  try {
    migrateToV20({
      getEvidenceDb: () => db,
      setSchemaVersion: (next) => { version = next; },
      log: { log() {} },
    });
    assert.equal(version, 20);
    const columns = db.prepare('PRAGMA table_info(session_runtime_authority_observations)').all();
    assert.ok(columns.some((column) => column.name === 'candidate_build_sha'));
    assert.ok(columns.some((column) => column.name === 'comparison_disposition'));
    assert.ok(columns.some((column) => column.name === 'stage'));
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_runtime_shadow_observations'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
});

test('authority evidence survives reopen, sequences monotonically, and conflicts fail closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-authority-evidence-'));
  const dbPath = path.join(dir, 'evidence.db');
  let db = null;
  try {
    db = new Database(dbPath);
    ensureSessionRuntimeAuthorityEvidenceSchema(db);
    let store = createAuthorityEvidenceStore({ db, maxRowsPerAuthority: 80 });
    assert.equal(store.append(observation(0)).observation.sequence, 1);
    assert.equal(store.append(observation(1)).observation.sequence, 2);
    db.close();

    db = new Database(dbPath);
    store = createAuthorityEvidenceStore({ db, maxRowsPerAuthority: 80 });
    assert.equal(store.append(observation(2)).observation.sequence, 3);
    assert.throws(
      () => store.append({ ...observation(2), candidateBuildSha: 'd'.repeat(40) }),
      (error) => error && error.code === 'SESSION_RUNTIME_AUTHORITY_EVIDENCE_CONFLICT',
    );
    const rows = store.list({
      authority: 'attachment',
      candidateContract: 'session-aggregate-v5',
      candidateBuildSha: BUILD,
    });
    assert.deepEqual(rows.map((row) => row.sequence), [1, 2, 3]);
    assert.equal(JSON.stringify(rows).includes('private'), false);
  } finally {
    try { db?.close(); } catch { /* expected: fixture may already be closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store readiness counts exact-build candidate, rollback, and post-deletion episodes', () => {
  const db = new Database(':memory:');
  try {
    const store = createAuthorityEvidenceStore({ db, maxRowsPerAuthority: 100 });
    for (let index = 0; index < 30; index += 1) store.append(observation(index));
    for (let index = 0; index < 5; index += 1) {
      store.append(observation(index, {
        observationId: 'observation-rollback-' + index,
        episodeId: 'episode-rollback-' + index,
        stage: 'rollback',
      }));
    }
    for (let index = 0; index < 30; index += 1) {
      store.append(observation(index, {
        observationId: 'observation-post-' + index,
        episodeId: 'episode-post-' + index,
        stage: 'post-deletion',
      }));
    }
    store.append(observation(99, {
      observationId: 'observation-other-build',
      episodeId: 'episode-other-build',
      candidateBuildSha: 'd'.repeat(40),
      candidateDigest: 'e'.repeat(64),
      outcome: 'mismatch',
      mismatchCode: 'old-build-mismatch',
    }));
    const readiness = store.readiness({
      authority: 'attachment',
      candidateContract: 'session-aggregate-v5',
      candidateBuildSha: BUILD,
      now: Date.parse('2026-09-04T12:00:00.000Z'),
    });
    assert.equal(readiness.ready, true);
    assert.equal(readiness.candidateEpisodes, 30);
    assert.equal(readiness.rollbackEpisodes, 5);
    assert.equal(readiness.postDeletionEpisodes, 30);
    assert.equal(readiness.ignoredBuildRows, 1);
    const aggregate = readAuthorityReadinessFromDb(db, {
      candidateBuildSha: BUILD,
      candidateContracts: { attachment: 'session-aggregate-v5' },
      now: Date.parse('2026-09-04T12:00:00.000Z'),
    });
    assert.equal(aggregate.qualifiable, true);
    assert.equal(aggregate.authorities.attachment.ready, true);
  } finally {
    db.close();
  }
});
