// @test-inputs: ../lib/remote-relay-store.js ../lib/owner-evidence-rows.js
'use strict';

// The owner-words evidence read performs NO DDL. `getSubmissionText` used to run `ensureRemoteRelaySchema`
// (a `CREATE TABLE IF NOT EXISTS`) on every ledger row, and the read-pool worker's ledger handle is a
// read-only proxy that REFUSES mutating SQL (workers/read-pool-worker/parts/02-parse-json.js:291, code
// CTM_READONLY_HANDLE). So every owner_question_close / owner-words check over a window with >=1 ledger
// row failed `evidence_unavailable`. `getSubmissionTextReadonly` is the twin that probes
// `sqlite_master` and answers `null` when the table is absent, so the evidence path never issues DDL.
//
// Tier: unit. In-memory better-sqlite3, a handle wrapper whose exec/prepare throw for the read-pool
// proxy's OWN mutating regex, a fake clock — no port, no timer, no real transcript.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const remoteRelayStore = require('../lib/remote-relay-store');
const { collectOwnerEvidence } = require('../lib/owner-evidence-rows');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em-readonly';
const T0 = 1_700_000_000_000;
const TEXT = 'keep going and restart the boxes';

// The read-pool proxy's OWN mutating-SQL regex, copied verbatim from
// workers/read-pool-worker/parts/02-parse-json.js (`_MUTATING_SQL_RE`). A handle that refuses exactly
// this shape is what the worker's ledger proxy is, so a test over it proves the evidence read never DDLs.
const MUTATING_SQL_RE = /^\s*(?:CREATE(?!\s+TEMP)|ALTER|DROP|INSERT|UPDATE|DELETE|REPLACE|VACUUM|REINDEX)\b/i;

function readonlyError(sql) {
  const err = new Error(`readonly handle: refusing to run ${String(sql).trim().split(/\s+/).slice(0, 3).join(' ')}`);
  err.code = 'CTM_READONLY_HANDLE';
  return err;
}

function fixtureDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

/** One ledger entry with its full text, written on the RAW handle (the write path owns the DDL). */
function seedSubmission(db, { id = 'msg-1', text = TEXT, sessionId = EM, createdAt = T0 } = {}) {
  db.prepare(`INSERT INTO ctm_remote_submissions
      (message_id, session_id, device_id, message_type, text_hash, text_preview, status, result_json,
       attempts, created_at, updated_at)
      VALUES (?, ?, '', 'session.send_message', ?, ?, 'accepted_by_terminal', '{}', 1, ?, ?)`)
    .run(id, sessionId, remoteRelayStore.submissionTextHash(text), text.slice(0, 240), createdAt, createdAt);
  db.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?, ?, ?)')
    .run(id, text, createdAt);
}

/**
 * The read-pool proxy's contract for the ledger handle: exec AND prepare throw for mutating SQL (the
 * proxy itself only gates `exec`, but a stricter wrapper still passes every legitimate SELECT the
 * evidence read issues); everything else delegates to the real in-memory handle.
 */
function readonlyWrapper(db) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec' || prop === 'prepare') {
        return (sql) => {
          if (MUTATING_SQL_RE.test(String(sql))) throw readonlyError(sql);
          return target[prop](sql);
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

// --- The twin exists, never DDLs, and answers null for missing table / unknown id ------------

test('getSubmissionTextReadonly is exported and issues no DDL on a database with no schema', () => {
  assert.equal(typeof remoteRelayStore.getSubmissionTextReadonly, 'function');

  const db = fixtureDb();
  const before = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n;
  assert.equal(before, 0, 'the fixture starts with no tables');

  assert.equal(remoteRelayStore.getSubmissionTextReadonly(db, 'anything'), null,
    'a missing table answers null, never throws');

  const after = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n;
  assert.equal(after, 0, 'the read created no table — no CREATE/ALTER ran');
});

test('the twin returns the row text for a known id and null for an unknown/blank id', () => {
  const db = fixtureDb();
  remoteRelayStore.ensureRemoteRelaySchema(db);
  seedSubmission(db, { id: 'msg-known' });

  assert.equal(remoteRelayStore.getSubmissionTextReadonly(db, 'msg-known'), TEXT);
  assert.equal(remoteRelayStore.getSubmissionTextReadonly(db, 'msg-absent'), null);
  assert.equal(remoteRelayStore.getSubmissionTextReadonly(db, ''), null);
  assert.equal(remoteRelayStore.getSubmissionTextReadonly(db, null), null);
});

// --- The evidence read runs through a mutating-refusing handle and returns evidence ----------

test('collectOwnerEvidence over a mutating-refusing handle with >=1 ledger row returns evidence', () => {
  const db = fixtureDb();
  remoteRelayStore.ensureRemoteRelaySchema(db);
  seedSubmission(db, { id: 'msg-evidence' });

  const evidence = collectOwnerEvidence(
    { ledgerDb: readonlyWrapper(db) },
    { sessionId: EM, sinceMs: 0, nowMs: T0 + 1000 },
  );

  assert.equal(evidence.programmaticSubmissions.length, 1, 'the one ledger row is read, not skipped');
  assert.equal(evidence.programmaticSubmissions[0].text, TEXT, 'the full text survives the readonly read');
  assert.equal(evidence.programmaticSubmissions[0].deviceId, '', 'no device_id on this row');
  assert.equal(evidence.programmaticSubmissions[0].ownerDevice, false, 'CTM-typed text is never the owner');
});

test('root cause: getSubmissionText on that same handle throws CTM_READONLY_HANDLE (the DDL removed)', () => {
  const db = fixtureDb();
  remoteRelayStore.ensureRemoteRelaySchema(db);
  seedSubmission(db, { id: 'msg-why' });

  assert.throws(
    () => remoteRelayStore.getSubmissionText(readonlyWrapper(db), 'msg-why'),
    (err) => err && err.code === 'CTM_READONLY_HANDLE',
    'the write-path reader still DDLs — which is exactly why the evidence path must not call it',
  );
});

// --- A real read fault (a SELECT throws) still propagates (owner-evidence-rows.js:330-332) ---

test('a SELECT fault in the full-text read propagates out of collectOwnerEvidence', () => {
  const db = fixtureDb();
  remoteRelayStore.ensureRemoteRelaySchema(db);
  seedSubmission(db, { id: 'msg-fault' });

  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          if (/SELECT\s+text\s+FROM\s+ctm_remote_submission_text/i.test(String(sql))) {
            throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
          }
          return target.prepare(sql);
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });

  assert.throws(
    () => collectOwnerEvidence({ ledgerDb: wrapped }, { sessionId: EM, sinceMs: 0, nowMs: T0 + 1000 }),
    /database is locked/,
    'a genuine read fault is never swallowed into "no evidence"',
  );
});

// --- Source-level guard — the evidence path never imports the DDL twin -------------------------------

test('owner-evidence-rows.js references getSubmissionTextReadonly only, never getSubmissionText(', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'owner-evidence-rows.js'), 'utf8');
  assert.ok(source.includes('getSubmissionTextReadonly('), 'the readonly twin is what the evidence path calls');
  assert.equal(source.includes('getSubmissionText('), false,
    'a bare getSubmissionText( call would reintroduce DDL on the read handle');
});
