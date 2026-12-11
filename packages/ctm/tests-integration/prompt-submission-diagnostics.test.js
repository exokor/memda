'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  _promptSubmissionDiagnosticsProjectionForTests,
} = require('../workers/read-pool-worker');
const { upsertRemoteSubmission } = require('../lib/remote-relay-store');
const tempDb = require('../tests/helpers/temp-db');

let tmpDir;
let db;

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prompt-submission-diag-'));
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db')];
  // Real production DDL, not hand-rolled CREATE TABLE — the previous hand-rolled
  // ctm_runtime_input_envelopes carried a `text` column production dropped (see
  // tests/read-pool-schema-contract.test.js). ctm_remote_submissions is created
  // lazily by lib/remote-relay-store.js's own ensureRemoteRelaySchema (called
  // implicitly by upsertRemoteSubmission below), matching what production does.
  db = require('../db');
  tempDb.cloneDb(tmpDir, { name: "task-manager.db", dbModule: db });
  // Hard rule (feedback-never-bare-initdb): assert the resolved DB is the
  // isolated temp dir, never the live primary, before any write.
  const tmpRoot = fs.realpathSync(os.tmpdir());
  assert.ok(fs.realpathSync(path.dirname(db.getDbPath())).startsWith(tmpRoot), `initDb resolved outside the temp dir: ${db.getDbPath()}`);
});

test.after(() => {
  try { db?.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: nothing to flush on a failed run */ }
  delete require.cache[require.resolve('../db')];
  delete process.env.CTM_DATA_DIR;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

test('prompt submission diagnostics are bounded, session-scoped, and surface every envelope namespace', () => {
  // ctm_remote_submissions and ctm_runtime_input_envelopes are both 'core'-domain
  // tables (lib/db-domains.js) and this fresh DB enrolls core as flipped by
  // default, so they live in core.db, not the base task-manager.db — db.dbFor()
  // resolves the physical file the same way production's routing does.
  const handle = db.dbFor('ctm_runtime_input_envelopes');
  const insertSubmission = (messageId, sessionId, messageType, status, result, atMs) => upsertRemoteSubmission(handle, {
    messageId, sessionId, messageType, status, result,
  }, atMs);
  insertSubmission('web-new', 'session-1', 'web.submit_prompt', 'response_started', { source: 'review' }, 20);
  insertSubmission('web-other', 'session-2', 'web.submit_prompt', 'failed', {}, 30);
  insertSubmission('phone', 'session-1', 'session.send_message', 'response_started', {}, 40);
  db.upsertRuntimeInputEnvelope({ inputId: 'web:web-new', ctmSessionId: 'session-1', result: 'delivered' });
  // Diagnostics used to hide every
  // non-'web:' envelope outright (LIKE 'web:%'), so the memda lane was invisible here. Both a
  // memda-lane and an unrecognized-prefix envelope for the SAME session must now come back,
  // each carrying a derived `namespace` so callers can still tell them apart.
  db.upsertRuntimeInputEnvelope({ inputId: 'memda:memda-new', ctmSessionId: 'session-1', result: 'delivered' });
  db.upsertRuntimeInputEnvelope({ inputId: 'queue:other', ctmSessionId: 'session-1', result: 'delivered' });
  // A different session's envelope must still be excluded (session scoping, unrelated to namespace).
  db.upsertRuntimeInputEnvelope({ inputId: 'web:other-session', ctmSessionId: 'session-2', result: 'delivered' });

  const result = _promptSubmissionDiagnosticsProjectionForTests(handle, { sessionId: 'session-1', limit: 10 });
  assert.deepEqual(result.submissions.map(row => row.message_id), ['web-new']);
  assert.equal(result.submissions[0].result.source, 'review');
  // The expectation is sorted with the SAME comparator the projection's callers sort with, never
  // a hand-written collation: the namespace prefix is a brand label, so its spelling decides the
  // order (memda/... vs a renamed brand) and a hard-coded list silently encodes one brand.
  assert.deepEqual(
    result.envelopes.map(row => ({ inputId: row.inputId, namespace: row.namespace })).sort((a, b) => a.inputId.localeCompare(b.inputId)),
    [
      { inputId: 'memda:memda-new', namespace: 'memda' },
      { inputId: 'queue:other', namespace: 'other' },
      { inputId: 'web:web-new', namespace: 'web' },
    ].sort((a, b) => a.inputId.localeCompare(b.inputId)),
  );
  const byMessage = _promptSubmissionDiagnosticsProjectionForTests(handle, { messageId: 'web-other' });
  assert.deepEqual(byMessage.submissions.map(row => row.message_id), ['web-other']);

  insertSubmission('web-old', 'session-1', 'web.submit_prompt', 'sent', {}, 10);
  insertSubmission('web-unrequested', 'session-1', 'web.submit_prompt', 'accepted', {}, 50);
  const byMessageIds = _promptSubmissionDiagnosticsProjectionForTests(handle, {
    sessionId: 'session-1',
    messageIds: ['web-old', 'web-other', 'web-new', 'web-old'],
  });
  assert.deepEqual(
    byMessageIds.submissions.map(row => row.message_id).sort(),
    ['web-new', 'web-old'],
    'exact lookups are deduplicated and remain scoped to the requested session',
  );
});
