'use strict';

// An older status sweep
// replaced `result_json`, so boot re-stamped many `pe-<n>` rows `source:'unknown'`. The index
// must still recognise CTM's own automated text from the message-id family, and must NOT match
// anything else whose source is not an automated one.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const {
  AUTOMATED_ID_PREFIXES, AUTOMATED_SOURCES, createAutomatedSubmissionIndex,
} = require('../lib/automated-submission-index');

// One session; ids and text are invented — never real session ids.
const SESSION = 'ctm-id-family-fixture';

function ledgerDb() {
  const d = new Database(':memory:');
  d.exec(`
    CREATE TABLE ctm_remote_submissions (
      message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, result_json TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE ctm_remote_submission_text (
      message_id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE program_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload_json TEXT NOT NULL
    );
  `);
  return d;
}

function seedSubmission(d, { messageId, source, text, sessionId = SESSION, updatedAt = 1000 }) {
  const result = source === undefined ? null : JSON.stringify({ source, reason: 'orphaned_restart' });
  d.prepare('INSERT INTO ctm_remote_submissions (message_id, session_id, result_json, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run(messageId, sessionId, result, updatedAt, updatedAt);
  d.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?,?,?)')
    .run(messageId, text, updatedAt);
}

function indexOver(d) {
  return createAutomatedSubmissionIndex({ getDb: () => d });
}

test('id-family fallback recognises a swept pe- row whose source was lost', () => {
  const d = ledgerDb();
  try {
    const text = '[program merge] 1 update — pe-7838\n';
    seedSubmission(d, { messageId: 'pe-7838', source: 'unknown', text });
    const hit = indexOver(d).match(SESSION, text);
    assert.equal(hit.source, 'program-events');
    assert.equal(hit.messageId, 'pe-7838');
    assert.ok(hit.sender);
  } finally {
    d.close();
  }
});

test('id-family fallback recognises lane-/park- rows as program-lane', () => {
  const d = ledgerDb();
  try {
    const laneText = '[program verify] lane-abcdef01\n';
    const parkText = '[program parked] park-cafebabe\n';
    seedSubmission(d, { messageId: 'lane-abcdef01', source: 'unknown', text: laneText });
    seedSubmission(d, { messageId: 'park-cafebabe', source: 'unknown', text: parkText });
    const index = indexOver(d);
    assert.equal(index.match(SESSION, laneText).source, 'program-lane');
    assert.equal(index.match(SESSION, parkText).source, 'program-lane');
    assert.equal(index.match(SESSION, laneText).messageId, 'lane-abcdef01');
  } finally {
    d.close();
  }
});

test('a stored automated source still wins; a foreign source and a foreign id do not match', () => {
  const d = ledgerDb();
  try {
    const stored = '[program stored] pe-1\n';
    const remoteText = 'remote-abcdef01 text\n';
    const queueText = 'queue panel text\n';
    const unknownId = 'ctm-abcdef01 text\n';
    seedSubmission(d, { messageId: 'pe-1', source: 'program-events', text: stored });
    seedSubmission(d, { messageId: 'remote-abcdef01', source: 'unknown', text: remoteText });
    seedSubmission(d, { messageId: 'queue-abcdef01', source: 'queue-panel', text: queueText });
    seedSubmission(d, { messageId: 'ctm-abcdef01', source: 'unknown', text: unknownId });
    const index = indexOver(d);
    assert.equal(index.match(SESSION, stored).source, 'program-events');
    assert.equal(index.match(SESSION, remoteText), null);
    assert.equal(index.match(SESSION, queueText), null);
    assert.equal(index.match(SESSION, unknownId), null);
  } finally {
    d.close();
  }
});

test('AUTOMATED_ID_PREFIXES is exported and frozen', () => {
  assert.deepEqual([...AUTOMATED_ID_PREFIXES], ['pe-', 'lane-', 'park-']);
  assert.ok(Object.isFrozen(AUTOMATED_ID_PREFIXES));
  assert.ok(AUTOMATED_SOURCES.includes('program-events'));
});
