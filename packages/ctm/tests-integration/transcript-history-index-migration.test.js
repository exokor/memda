'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

test('unsplit boot ensure installs history indexes without advancing the version ladder', () => {
  const { ensureTranscriptHistoryIndexes } = require('../lib/migrations/v22-transcript-history-indexes');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE transcript_events (id INTEGER PRIMARY KEY, ctm_session_id TEXT, agent_session_id TEXT, timestamp TEXT, seq INTEGER)');
    ensureTranscriptHistoryIndexes(db);
    ensureTranscriptHistoryIndexes(db);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='index'").get().n, 2);
  } finally { db.close(); }
});

test('history seek migration installs both canonical and legacy indexes idempotently', () => {
  const { migrateToV22 } = require('../lib/migrations/v22-transcript-history-indexes');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE transcript_events (id INTEGER PRIMARY KEY, ctm_session_id TEXT, agent_session_id TEXT, timestamp TEXT, seq INTEGER, content TEXT)');
    db.prepare('INSERT INTO transcript_events VALUES (1, ?, ?, ?, 0, ?)').run('fixture', 'agent-fixture', '2026-01-01', 'preserved');
    const versions = [];
    const options = { getDb: () => db, setSchemaVersion: (version) => versions.push(version), log: { log() {} } };
    migrateToV22(options);
    migrateToV22(options);
    assert.deepEqual(versions, [22, 22]);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name").all().map((row) => row.name);
    assert.deepEqual(indexes, ['idx_transcript_events_agent_history', 'idx_transcript_events_ctm_history']);
    assert.equal(db.prepare('SELECT content FROM transcript_events WHERE id=1').get().content, 'preserved');
  } finally { db.close(); }
});

test('history seek migration never advances the schema version after a DDL failure', () => {
  const { migrateToV22 } = require('../lib/migrations/v22-transcript-history-indexes');
  const db = new Database(':memory:');
  try {
    let advanced = false;
    assert.throws(() => migrateToV22({ getDb: () => db, setSchemaVersion: () => { advanced = true; }, log: { log() {} } }));
    assert.equal(advanced, false);
  } finally { db.close(); }
});
