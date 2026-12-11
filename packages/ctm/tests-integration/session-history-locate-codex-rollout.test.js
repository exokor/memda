'use strict';
// locateCodexRollout(threadId, opts) is the boundary parser for a
// `codex resume <X>` target. The Codex state DB (threads table) is the authority for "does
// thread X exist" -- this never walks ~/.codex/sessions. See lib/session-history.js for the
// full status contract.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { locateCodexRollout } = require('../lib/session-history');

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-locate-codex-rollout-'));
}

function writeRollout(tmpDir, threadId, cwd = tmpDir) {
  const filePath = path.join(tmpDir, `rollout-2026-05-01T00-00-00-${threadId}.jsonl`);
  const rows = [
    { type: 'session_meta', timestamp: '2026-05-01T00:00:00.000Z', payload: { id: threadId, cwd, timestamp: '2026-05-01T00:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
  ];
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return filePath;
}

function makeStateDb(homeDir) {
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  const db = new Database(path.join(homeDir, '.codex', 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT)');
  return db;
}

test('locateCodexRollout: invalid_id for a non-UUID target (e.g. a CTM tab uuid is still a UUID shape -- this covers garbage/short strings)', () => {
  const result = locateCodexRollout('not-a-uuid');
  assert.strictEqual(result.status, 'invalid_id');
  assert.strictEqual(result.rolloutPath, '');
  assert.strictEqual(result.stateRow, null);
});

test('locateCodexRollout: state_db_unavailable when openStateDb throws', () => {
  const thrown = Object.assign(new Error('cannot open'), { code: 'SQLITE_CANTOPEN' });
  const result = locateCodexRollout('5e55111d-5e55-7311-8aff-93e3f0473052', {
    openStateDb: () => { throw thrown; },
  });
  assert.strictEqual(result.status, 'state_db_unavailable');
  assert.strictEqual(result.error, 'SQLITE_CANTOPEN');
});

test('locateCodexRollout: state_db_unavailable with error state_db_missing when the DB file itself is absent (openStateDb returns null)', () => {
  const result = locateCodexRollout('5e55111d-5e55-7311-8aff-93e3f0473052', {
    openStateDb: () => null,
  });
  assert.strictEqual(result.status, 'state_db_unavailable');
  assert.strictEqual(result.error, 'state_db_missing');
});

test('locateCodexRollout: unknown_thread when the threads table has no row for the id (this is the CTM-tab-uuid-as-resume-target case)', () => {
  const tmp = makeTmp();
  try {
    const db = makeStateDb(tmp);
    db.close();
    const result = locateCodexRollout('5e55111d-5e55-7311-8aff-93e3f0473052', { homeDir: tmp });
    assert.strictEqual(result.status, 'unknown_thread');
    assert.strictEqual(result.rolloutPath, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('locateCodexRollout: rollout_missing when the row exists but the rollout file is gone from disk', () => {
  const tmp = makeTmp();
  try {
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const db = makeStateDb(tmp);
    db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(threadId, path.join(tmp, 'gone.jsonl'));
    db.close();
    const result = locateCodexRollout(threadId, { homeDir: tmp });
    assert.strictEqual(result.status, 'rollout_missing');
    assert.strictEqual(result.rolloutPath, path.join(tmp, 'gone.jsonl'));
    assert.ok(result.stateRow);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('locateCodexRollout: found when the row exists and the file on disk matches the thread id', () => {
  const tmp = makeTmp();
  try {
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutPath = writeRollout(tmp, threadId);
    const db = makeStateDb(tmp);
    db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(threadId, rolloutPath);
    db.close();
    const result = locateCodexRollout(threadId, { homeDir: tmp });
    assert.strictEqual(result.status, 'found');
    assert.strictEqual(result.rolloutPath, rolloutPath);
    assert.strictEqual(result.stateRow.id, threadId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('locateCodexRollout: row present but the file id mismatches and the rollout index is not fresh -> rollout_missing (never walks the filesystem)', () => {
  const tmp = makeTmp();
  try {
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const otherId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const rolloutPath = writeRollout(tmp, otherId); // filename + session_meta id both = otherId
    const db = makeStateDb(tmp);
    db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(threadId, rolloutPath);
    db.close();
    const result = locateCodexRollout(threadId, { homeDir: tmp });
    assert.strictEqual(result.status, 'rollout_missing');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('locateCodexRollout: closes the DB handle in finally even on the happy path', () => {
  const tmp = makeTmp();
  try {
    const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const db = makeStateDb(tmp);
    db.close();
    let closeCalls = 0;
    const fakeDb = {
      prepare: () => ({ get: () => null }),
      close: () => { closeCalls += 1; },
    };
    const result = locateCodexRollout(threadId, { homeDir: tmp, openStateDb: () => fakeDb });
    assert.strictEqual(result.status, 'unknown_thread');
    assert.strictEqual(closeCalls, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('locateCodexRollout: closes the DB handle in finally even when the query throws', () => {
  const threadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
  let closeCalls = 0;
  const fakeDb = {
    prepare: () => { throw new Error('boom'); },
    close: () => { closeCalls += 1; },
  };
  const result = locateCodexRollout(threadId, { openStateDb: () => fakeDb });
  assert.strictEqual(result.status, 'state_db_unavailable');
  assert.strictEqual(closeCalls, 1);
});
