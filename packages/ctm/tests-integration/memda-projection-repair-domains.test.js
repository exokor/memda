'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { MEMDA_HISTORY_PROJECTOR_VERSION } = require('../lib/memda-history-projection');

function createFirehoseFixture(dbPath, sessionId) {
  const handle = new Database(dbPath);
  handle.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE session_message_rows (
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT DEFAULT '',
      meta TEXT DEFAULT '',
      message_uuid TEXT DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'conversation',
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE TABLE session_message_rows_generations (
      ctm_session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE memda_history_projection_manifests (
      ctm_session_id TEXT PRIMARY KEY,
      projector_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      projection_epoch INTEGER NOT NULL,
      row_generation INTEGER NOT NULL,
      row_count INTEGER NOT NULL,
      prompt_count INTEGER NOT NULL,
      identity_digest TEXT NOT NULL,
      root_count INTEGER NOT NULL,
      dangling_parent_count INTEGER NOT NULL,
      cycle_count INTEGER NOT NULL,
      duplicate_identity_count INTEGER NOT NULL,
      head_uuid TEXT NOT NULL,
      built_at TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      diagnostics TEXT NOT NULL DEFAULT '',
      checkpoints TEXT NOT NULL DEFAULT ''
    );
  `);
  handle.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    .run('domain_routing_flip:core', JSON.stringify('flipped'));
  handle.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta,
     message_uuid, source_id, kind)
    VALUES (?, 0, 'user', 'hello', '2026-08-01T00:00:00Z', '{}',
            'durable-user', ?, 'conversation')`).run(sessionId, `memda:${sessionId}`);
  handle.prepare(`INSERT INTO session_message_rows_generations
    (ctm_session_id, generation) VALUES (?, 1)`).run(sessionId);
  handle.prepare(`INSERT INTO memda_history_projection_manifests
    (ctm_session_id, projector_version, status, projection_epoch,
     row_generation, row_count, prompt_count, identity_digest,
     root_count, dangling_parent_count, cycle_count, duplicate_identity_count,
     head_uuid, built_at, error, diagnostics, checkpoints)
    VALUES (?, ?, 'valid', 1, 0, 1, 1, '', 1, 0, 0, 0,
            'durable-user', '2026-07-01T00:00:00Z', '', '', '')`
  ).run(sessionId, MEMDA_HISTORY_PROJECTOR_VERSION - 1);
  handle.close();
}

test('DB-owner repair crosses the physical domain split and updates firehose truth', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-projection-domains-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const corePath = resolveDomainDbPath('core', dbPath, { splitEnabled: true, flipped: true });
  const sessionId = 'split-domain-memda';
  const previousSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  let worker;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    createFirehoseFixture(dbPath, sessionId);
    const core = new Database(corePath);
    core.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    core.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(sessionId);
    core.close();

    worker = createDbOwnerWorkerClient({ dbPath });
    const result = await worker.request('repairMemdaHistoryProjectionManifests', {
      sessionId,
      limit: 1,
      force: true,
    }, { priority: 'low', requestClass: 'background' });
    assert.equal(result.repaired, 1);

    const check = new Database(dbPath, { readonly: true });
    const manifest = check.prepare(`SELECT projector_version, status, row_generation,
      row_count, identity_digest FROM memda_history_projection_manifests
      WHERE ctm_session_id=?`).get(sessionId);
    check.close();
    assert.equal(manifest.projector_version, MEMDA_HISTORY_PROJECTOR_VERSION);
    assert.equal(manifest.status, 'valid');
    assert.equal(manifest.row_generation, 1);
    assert.equal(manifest.row_count, 1);
    assert.match(manifest.identity_digest, /^[a-f0-9]{64}$/);
  } finally {
    try { if (worker) await worker.close(); } catch {}
    if (previousSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousSplit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DB-owner repair reports missing firehose schema instead of fabricated success', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-projection-schema-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const previousSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  let worker;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    const handle = new Database(dbPath);
    handle.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    handle.close();
    worker = createDbOwnerWorkerClient({ dbPath });
    await assert.rejects(
      worker.request('repairMemdaHistoryProjectionManifests', { limit: 1 }, {
        priority: 'low', requestClass: 'background',
      }),
      (error) => error?.code === 'PROJECTION_REPAIR_SCHEMA_UNAVAILABLE',
    );
  } finally {
    try { if (worker) await worker.close(); } catch {}
    if (previousSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousSplit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
