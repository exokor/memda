// @test-inputs: ../lib/owner-evidence-rows.js ../lib/remote-relay-store.js ../lib/remote-submission-read-query.js ../workers/read-pool-worker.js ../workers/read-pool-worker/parts/02-parse-json.js
'use strict';

// `collectOwnerEvidence` read
// through the REAL read-pool RO-ROUTED proxy (`_readonlyRoutedDb`), with at least one ledger row in
// the window, must return rows and never throw.
//
// WHY THIS IS THE REGRESSION. A change added `_MUTATING_SQL_RE` to the readonly proxy's `exec`, so a
// `CREATE TABLE IF NOT EXISTS` (even the idempotent form) is refused with CTM_READONLY_HANDLE. The
// owner-evidence read called `getSubmissionText`, which ran `ensureRemoteRelaySchema(db)` first — DDL on
// a read-only handle — so EVERY evidence read threw and every owner-words attempt answered
// `evidence_unavailable`. routes the read
// path through the ensure-free `getSubmissionTextReadonly`.
//
// On the base revision this test fails: `collectOwnerEvidence` throws CTM_READONLY_HANDLE. With the fix it
// returns the ledger row.
//
// Tier: unit. A file-backed temp DB (the proxy opens a path with `fileMustExist`, readonly), the real
// store DDL on the writable handle, then the real worker proxy for the read — no port, no timer.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const worker = require('../workers/read-pool-worker');
const { collectOwnerEvidence } = require('../lib/owner-evidence-rows');
const { ensureRemoteRelaySchema, getSubmissionText, submissionTextHash } = require('../lib/remote-relay-store');

const SESSION = 'sess-readonly-pool';
const MESSAGE_ID = 'remote-v2:wp0-e1';
const OWNER_TEXT = 'go box-a restart';
const T0 = 1_700_000_000_000;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'owner-evidence-ro-'));
}

/** A fresh schema'd file DB with ONE submission row (text + preview + hash) in the window. */
function seedLedger(dbPath) {
  const db = new Database(dbPath);
  try {
    ensureRemoteRelaySchema(db);
    db.prepare(`INSERT INTO ctm_remote_submissions
        (message_id, session_id, device_id, message_type, text_hash, text_preview, status, result_json,
         attempts, created_at, updated_at)
        VALUES (?, ?, '', 'session.send_message', ?, ?, 'accepted_by_terminal', '{}', 1, ?, ?)`)
      .run(MESSAGE_ID, SESSION, submissionTextHash(OWNER_TEXT), OWNER_TEXT, T0, T0);
    db.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?, ?, ?)')
      .run(MESSAGE_ID, OWNER_TEXT, T0);
  } finally {
    db.close();
  }
}

test('collectOwnerEvidence returns ledger rows through the real readonly routed proxy', () => {
  const dir = tmpDir();
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    seedLedger(dbPath);
    worker._resetReadonlyDbForTests();
    const proxy = worker._readonlyRoutedDbForTests(dbPath);
    let evidence;
    assert.doesNotThrow(() => {
      evidence = collectOwnerEvidence(
        { transcriptDb: proxy, ledgerDb: proxy, programDb: proxy, deviceDb: proxy },
        { sessionId: SESSION, sinceMs: T0 - 60_000, nowMs: T0 + 60_000 },
      );
    }, 'the evidence read must not run DDL on the readonly handle (CTM_READONLY_HANDLE)');
    assert.equal(evidence.programmaticSubmissions.length, 1, 'the one ledger row in the window is returned');
    assert.equal(evidence.programmaticSubmissions[0].id, MESSAGE_ID, 'the row keeps its own message id');
    assert.equal(evidence.programmaticSubmissions[0].text, OWNER_TEXT, 'the full submission text is read without a schema ensure');
  } finally {
    worker._resetReadonlyDbForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('makes the ensure-carrying getSubmissionText safe on the readonly proxy too', () => {
  const dir = tmpDir();
  const dbPath = path.join(dir, 'task-manager.db');
  const emptyDir = tmpDir();
  const emptyPath = path.join(emptyDir, 'empty.db');
  const { getSubmissionTextReadonly } = require('../lib/remote-relay-store');
  try {
    seedLedger(dbPath);
    const empty = new Database(emptyPath);
    empty.close();
    worker._resetReadonlyDbForTests();
    // EnsureRemoteRelaySchema now returns early on a readonly handle (the writable
    // owner made the schema), so the ensure-carrying getter is safe here too — the CTM_READONLY_HANDLE
    // throw this test used to document is gone.
    const proxy = worker._readonlyRoutedDbForTests(dbPath);
    assert.doesNotThrow(() => getSubmissionText(proxy, MESSAGE_ID),
      'ensureRemoteRelaySchema skips DDL on a readonly handle');
    assert.equal(getSubmissionText(proxy, MESSAGE_ID), OWNER_TEXT,
      'the ensure-carrying getter reads the same row with no DDL on the readonly proxy');
    // The ensure-free getter reads the very same row without touching DDL.
    assert.equal(getSubmissionTextReadonly(proxy, MESSAGE_ID), OWNER_TEXT, 'the readonly getter reads the row with no DDL');
    // A missing table (a database that never ran the writable schema) is an honest null, not a throw.
    worker._resetReadonlyDbForTests();
    assert.equal(getSubmissionTextReadonly(worker._readonlyRoutedDbForTests(emptyPath), MESSAGE_ID), null,
      'an absent table reads as null on the readonly getter');
  } finally {
    worker._resetReadonlyDbForTests();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});
