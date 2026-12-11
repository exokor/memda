'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  createSessionRuntimeShadowEvidenceStore,
} = require('../lib/session-runtime/shadow-evidence-store');

const DIGEST = 'a'.repeat(64);

function observation(id, scenarioClass) {
  return {
    observationId: id,
    sessionId: 'session-restart',
    authority: 'attachment',
    scenarioClass,
    eventType: 'attach-requested',
    legacyDigest: DIGEST,
    runtimeDigest: DIGEST,
    matched: true,
    observedAt: '2026-08-31T10:00:00.000Z',
    expiresAt: '2026-09-30T10:00:00.000Z',
  };
}

test('session runtime shadow evidence survives restart with monotonic per-authority sequence and bounded retention', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-runtime-shadow-'));
  const dbPath = path.join(dir, 'shadow.db');
  let db = null;
  try {
    db = new Database(dbPath);
    let store = createSessionRuntimeShadowEvidenceStore({
      db,
      maxRowsPerAuthority: 2,
      minimumObservations: 2,
      requiredScenarioClassesByAuthority: {
        attachment: ['reconnect', 'restart-reconnect'],
      },
    });
    assert.equal(store.append(observation('z-first', 'reconnect')).observation.sequence, 1);
    assert.equal(store.append(observation('m-second', 'restart-reconnect')).observation.sequence, 2);
    db.close();

    db = new Database(dbPath);
    store = createSessionRuntimeShadowEvidenceStore({
      db,
      maxRowsPerAuthority: 2,
      minimumObservations: 2,
      requiredScenarioClassesByAuthority: {
        attachment: ['reconnect', 'restart-reconnect'],
      },
    });
    assert.equal(store.append(observation('a-third', 'reconnect')).observation.sequence, 3);
    const rows = store.list('attachment');
    assert.deepEqual(rows.map((row) => row.sequence), [2, 3]);
    assert.equal(rows.some((row) => JSON.stringify(row).includes('private')), false);
    const readiness = store.readiness('attachment', {
      now: Date.parse('2026-09-01T10:00:00.000Z'),
    });
    assert.equal(readiness.ready, true);
    assert.equal(readiness.restartReconnectObserved, true);
  } finally {
    try { db?.close(); } catch { /* best-effort fixture cleanup */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
