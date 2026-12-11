'use strict';

// Phase 2 regression guard: deleteCtmSession purges the session's FTS rows with a
// single set-based DELETE (rowid IN subquery) instead of a per-message loop. This
// verifies the destructive path still removes exactly the target session's rows and
// leaves other sessions intact.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delete-fts-'));
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  tempDb.cloneDb(dir, { name: "t.db", dbModule: db });
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('deleteCtmSession set-based FTS cleanup removes only the target session rows', () => {
  const d = db.getDb();
  db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?,?,?)').run('S1', 'claude', new Date().toISOString());
  db.dbFor('ctm_sessions').prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?,?,?)').run('S2', 'claude', new Date().toISOString());

  const insMsg = d.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content) VALUES (?,?,?,?)');
  const insFts = d.prepare('INSERT INTO session_messages_fts(rowid, content) VALUES (?,?)');
  let index = 0;
  for (const s of ['S1', 'S1', 'S1', 'S2', 'S2']) {
    const r = insMsg.run(s, index++, 'user', `msg ${s}`);
    insFts.run(r.lastInsertRowid, `msg ${s}`);
  }

  db.upsertSessionAnalysis({ session_id: 'S1', title: 'target analysis title' });
  db.upsertSessionAnalysis({ session_id: 'S2', title: 'retained analysis title' });

  assert.equal(d.prepare('SELECT count(*) c FROM session_messages_fts').get().c, 5);
  assert.equal(db.dbFor('session_analyses_fts').prepare('SELECT count(*) c FROM session_analyses_fts').get().c, 2);

  db.deleteCtmSession('S1');

  assert.equal(d.prepare('SELECT count(*) c FROM session_messages WHERE ctm_session_id = ?').get('S1').c, 0, 'S1 messages gone');
  assert.equal(d.prepare('SELECT count(*) c FROM session_messages WHERE ctm_session_id = ?').get('S2').c, 2, 'S2 messages intact');
  assert.equal(d.prepare('SELECT count(*) c FROM session_messages_fts').get().c, 2, 'only S2 FTS rows remain');
  assert.equal(db.dbFor('session_analyses').prepare('SELECT count(*) c FROM session_analyses WHERE ctm_session_id = ?').get('S1').c, 0, 'S1 analysis gone');
  assert.equal(db.dbFor('session_analyses').prepare('SELECT count(*) c FROM session_analyses WHERE ctm_session_id = ?').get('S2').c, 1, 'S2 analysis intact');
  assert.equal(db.dbFor('session_analyses_fts').prepare('SELECT count(*) c FROM session_analyses_fts').get().c, 1, 'only S2 analysis FTS row remains');
  assert.equal(db.ftsSearchAnalyses('retained', 10)[0]?.session_id, 'S2');
});

// Every session-delete path removes conversation_turn_index_v2 rows.
{
const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const seedIndexed = (sessionId) => {
  const d = db.getDb();
  commitConversationBatchV2(d, {
    items: [
      { stableKey: `${sessionId}-u`, sessionId, turnId: 't1', kind: 'user_prompt', text: 'hello', provenance: 'human', provider: 'claude', model: '', createdAtMs: 1, positionKey: 'p0001' },
      { stableKey: `${sessionId}-a`, sessionId, turnId: 't1', kind: 'assistant_final', text: 'hi', provenance: '', provider: 'claude', model: 'm', createdAtMs: 2, positionKey: 'p0002' },
    ],
    cursor: { sourceId: `claude:${sessionId}`, provider: 'claude', sourceFingerprint: 'fp', byteOffset: 1, sourceSize: 1, parserVersion: 2 },
  });
  return d;
};
const indexRows = (d, id) => d.prepare('SELECT COUNT(*) AS n FROM conversation_turn_index_v2 WHERE session_id=?').get(id).n;

test('a discarded stale session replica leaves no turn index rows behind', () => {
  const d = seedIndexed('replica-1');
  assert.equal(indexRows(d, 'replica-1'), 1);
  db._discardStaleSessionReplicaOnHandle(d, 'replica-1', 'peer-1');
  assert.equal(indexRows(d, 'replica-1'), 0);
  assert.equal(d.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id=?').get('replica-1').n, 0);
});
test('deleteCtmSession (non-split path) removes the session turn index rows', () => {
  const prior = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  let flagOffDir = '';
  try {
    // a fresh non-split database: the flag is read when the handle is opened
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: nothing to close */ }
    flagOffDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delete-flag-off-'));
    tempDb.cloneDb(flagOffDir, { name: 't.db', dbModule: db });
    const d = seedIndexed('del-flag-off');
    assert.equal(indexRows(d, 'del-flag-off'), 1);
    db.deleteCtmSession('del-flag-off');
    assert.equal(indexRows(d, 'del-flag-off'), 0);
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: already closed */ }
    if (flagOffDir) fs.rmSync(flagOffDir, { recursive: true, force: true });
    if (prior === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = prior;
  }
});

}
