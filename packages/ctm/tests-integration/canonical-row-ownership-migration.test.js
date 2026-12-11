'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { ensureTranscriptTables } = require('../lib/transcript-store');
const {
  ensureCanonicalOwnershipMigrationSchema,
  runCanonicalOwnershipMigration,
} = require('../lib/migrations/v13-canonical-row-ownership');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-migration-'));
  const db = new Database(path.join(dir, 'db.sqlite'));
  db.exec(`
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      jsonl_path TEXT DEFAULT ''
    );
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT DEFAULT '',
      meta TEXT DEFAULT '{}',
      source_id TEXT DEFAULT '',
      source_path TEXT DEFAULT '',
      source_provider TEXT DEFAULT '',
      source_seq INTEGER DEFAULT 0,
      byte_start INTEGER DEFAULT 0,
      byte_end INTEGER DEFAULT 0,
      event_hash TEXT DEFAULT '',
      message_uuid TEXT DEFAULT '',
      parent_uuid TEXT DEFAULT '',
      parser_version INTEGER DEFAULT 0,
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE UNIQUE INDEX idx_test_rows_uuid
      ON session_message_rows(ctm_session_id, message_uuid) WHERE message_uuid != '';
    CREATE INDEX idx_test_rows_hash
      ON session_message_rows(ctm_session_id, event_hash) WHERE event_hash != '';
  `);
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureCanonicalOwnershipMigrationSchema(db);
  try { fn(db, dir); } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedMappedSource(db, dir, { agent = 'rollout-a', owner = 'ctm-a' } = {}) {
  const file = path.join(dir, `${agent}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  const stat = fs.statSync(file);
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path) VALUES (?, ?, ?)')
    .run(agent, owner, file);
  db.prepare(`
    INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, size, offset, partial_line, parser_version)
    VALUES (?, ?, ?, 'codex', ?, ?, '', 3)
  `).run(file, agent, owner, stat.size, stat.size);
  return { agent, owner, file };
}

function insertRow(db, { ctm, index, text, uuid = '', hash = '', role = 'user' }) {
  db.prepare(`
    INSERT INTO session_message_rows
      (ctm_session_id, message_index, role, text, timestamp, source_id, event_hash, message_uuid)
    VALUES (?, ?, ?, ?, '2026-07-14T00:00:00.000Z', 'rollout-a', ?, ?)
  `).run(ctm, index, role, text, hash, uuid);
}

test('automatic owner migration removes only proven alias duplicates and is idempotent', () => {
  withDb((db, dir) => {
    const { agent, owner } = seedMappedSource(db, dir);
    insertRow(db, { ctm: owner, index: 0, text: 'canonical prompt', uuid: 'u-1', hash: 'h-1' });
    insertRow(db, { ctm: agent, index: 0, text: 'canonical prompt', uuid: 'u-1', hash: 'h-1' });

    const first = runCanonicalOwnershipMigration(db, { limit: 10 });
    assert.equal(first.complete, 1);
    assert.equal(first.duplicatesRemoved, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?').get(agent).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?').get(owner).n, 1);
    assert.equal(
      db.prepare('SELECT state FROM session_row_owner_migrations WHERE agent_session_id = ?').get(agent).state,
      'complete',
    );

    const second = runCanonicalOwnershipMigration(db, { limit: 10 });
    assert.equal(second.duplicatesRemoved, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_message_rows').get().n, 1);
  });
});

test('owner migration preserves and blocks unmatched renderable alias rows', () => {
  withDb((db, dir) => {
    const { agent } = seedMappedSource(db, dir);
    insertRow(db, { ctm: agent, index: 0, text: 'unmatched history', uuid: 'legacy-u', hash: 'legacy-h' });

    const result = runCanonicalOwnershipMigration(db, { limit: 10, replaySources: false });
    assert.equal(result.blocked, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?').get(agent).n, 1,
      'migration must never silently drop unmatched history');
    const state = db.prepare(
      'SELECT state, unmatched_rows, last_error FROM session_row_owner_migrations WHERE agent_session_id = ?'
    ).get(agent);
    assert.equal(state.state, 'blocked');
    assert.equal(state.unmatched_rows, 1);
    assert.match(state.last_error, /unmatched renderable/i);
  });
});

test('owner migration checkpoints duplicate repair in bounded row batches', () => {
  withDb((db, dir) => {
    const { agent, owner } = seedMappedSource(db, dir);
    for (let index = 0; index < 3; index += 1) {
      insertRow(db, { ctm: owner, index, text: `canonical ${index}`, uuid: `u-${index}`, hash: `h-${index}` });
      insertRow(db, { ctm: agent, index, text: `canonical ${index}`, uuid: `u-${index}`, hash: `h-${index}` });
    }

    const first = runCanonicalOwnershipMigration(db, { limit: 1, batchSize: 1 });
    assert.equal(first.reconciling, 1);
    assert.equal(first.duplicatesRemoved, 1);
    assert.equal(aliasCountForTest(db, agent), 2);

    const second = runCanonicalOwnershipMigration(db, { limit: 1, batchSize: 1 });
    assert.equal(second.reconciling, 1);
    assert.equal(second.duplicatesRemoved, 1);
    assert.equal(aliasCountForTest(db, agent), 1);

    const third = runCanonicalOwnershipMigration(db, { limit: 1, batchSize: 1 });
    assert.equal(third.complete, 1);
    assert.equal(third.duplicatesRemoved, 1);
    assert.equal(aliasCountForTest(db, agent), 0);
  });
});

test('blocked alias partitions do not starve later repairable candidates', () => {
  withDb((db, dir) => {
    const blocked = seedMappedSource(db, dir, { agent: 'agent-a', owner: 'owner-a' });
    const repairable = seedMappedSource(db, dir, { agent: 'agent-b', owner: 'owner-b' });
    insertRow(db, {
      ctm: blocked.agent,
      index: 0,
      text: 'unmatched legacy row',
      uuid: 'blocked-u',
      hash: 'blocked-h',
    });
    insertRow(db, {
      ctm: repairable.owner,
      index: 0,
      text: 'canonical row',
      uuid: 'repair-u',
      hash: 'repair-h',
    });
    insertRow(db, {
      ctm: repairable.agent,
      index: 0,
      text: 'canonical row',
      uuid: 'repair-u',
      hash: 'repair-h',
    });

    const first = runCanonicalOwnershipMigration(db, {
      limit: 1,
      batchSize: 10,
      replaySources: false,
    });
    assert.equal(first.blocked, 1);
    assert.equal(aliasCountForTest(db, repairable.agent), 1);

    const second = runCanonicalOwnershipMigration(db, {
      limit: 1,
      batchSize: 10,
      replaySources: false,
    });
    assert.equal(second.complete, 1);
    assert.equal(second.duplicatesRemoved, 1);
    assert.equal(aliasCountForTest(db, repairable.agent), 0);
    assert.equal(aliasCountForTest(db, blocked.agent), 1);
  });
});

test('owner migration yields before starting another candidate when urgent work is pending', () => {
  withDb((db, dir) => {
    const { agent, owner } = seedMappedSource(db, dir);
    insertRow(db, { ctm: owner, index: 0, text: 'canonical', uuid: 'yield-u', hash: 'yield-h' });
    insertRow(db, { ctm: agent, index: 0, text: 'canonical', uuid: 'yield-u', hash: 'yield-h' });

    const result = runCanonicalOwnershipMigration(db, {
      limit: 1,
      shouldYieldToUrgent: () => true,
    });
    assert.equal(result.yieldedToUrgent, true);
    assert.equal(result.processed, 0);
    assert.equal(aliasCountForTest(db, agent), 1);
  });
});

function aliasCountForTest(db, agentId) {
  return Number(db.prepare(
    'SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?'
  ).get(agentId).n);
}
