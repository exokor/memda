'use strict';

// Split out of tests-integration/remote-relay.test.js (frozen at its file-size cap) so the
// orphan-sweep merge rule has its own home.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const remoteStore = require('../lib/remote-relay-store');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-relay-orphan-'));
  const db = tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: dbModule });
  remoteStore.ensureRemoteRelaySchema(db);
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: the db may already be closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
}

// The restart sweep MERGES the
// orphan reason into result_json — it must never replace it, because the boot sweep in
// server/init/07.js re-reads `source` from that column.
test('orphan expiry merges the reason into result_json and keeps the stored source', () => {
  const { db, dir } = initTempDb();
  try {
    const now = 100_000;
    remoteStore.upsertRemoteSubmission(db, {
      messageId: 'pe-7838', sessionId: 'session-1', messageType: 'session.send_message',
      text: 'program update', status: 'observing', createdAt: 1,
      result: { source: 'program-events', reason: 'enter_sent' },
    }, 1);
    remoteStore.upsertRemoteSubmission(db, {
      messageId: 'null-result', sessionId: 'session-1', messageType: 'web.submit_prompt',
      text: 'no result yet', status: 'observing', createdAt: 1,
    }, 1);
    db.prepare('UPDATE ctm_remote_submissions SET result_json = NULL WHERE message_id = ?').run('null-result');
    remoteStore.upsertRemoteSubmission(db, {
      messageId: 'bad-json', sessionId: 'session-1', messageType: 'web.submit_prompt',
      text: 'corrupt result', status: 'observing', createdAt: 1,
    }, 1);
    db.prepare('UPDATE ctm_remote_submissions SET result_json = ? WHERE message_id = ?').run('not-json{', 'bad-json');

    const expired = remoteStore.expireOrphanedSubmissions(db, { nowMs: now, olderThanMs: 45_000 });
    assert.equal(expired.length, 3);

    const merged = db.prepare(`
      SELECT json_extract(result_json, '$.source') AS source,
             json_extract(result_json, '$.reason') AS reason,
             status, last_error
        FROM ctm_remote_submissions WHERE message_id = ?
    `).get('pe-7838');
    assert.equal(merged.source, 'program-events');
    assert.equal(merged.reason, 'orphaned_restart');
    assert.equal(merged.status, 'needs_attention');
    assert.equal(merged.last_error, 'orphaned_restart');
    // The reason key it already carried is overwritten; nothing else survives or is invented.
    assert.deepEqual(remoteStore.getRemoteSubmission(db, 'pe-7838').result, { source: 'program-events', reason: 'orphaned_restart' });

    for (const id of ['null-result', 'bad-json']) {
      const row = remoteStore.getRemoteSubmission(db, id);
      assert.equal(row.status, 'needs_attention');
      assert.equal(row.last_error, 'orphaned_restart');
      assert.deepEqual(row.result, { reason: 'orphaned_restart' });
    }
  } finally {
    closeTempDb(dir);
  }
});
